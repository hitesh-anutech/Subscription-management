import {
  BadRequestException, Injectable, Logger,
  NotFoundException, UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { BillingCycle, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { SettingsService } from '../settings/settings.service';
import type { AuthUser } from '../auth/decorators/current-user.decorator';
import type { AppConfig } from '../config/configuration';
import type { CreateQuickQuoteDto, UpdateQuickQuoteDto, SendQuoteDto, AcceptQuoteDto, RejectQuoteDto } from './dto/quick-quotes.dto';
import { ZohoService } from '../zoho/zoho.service';

const CURRENCY_SYMBOLS: Record<string, string> = {
  INR: '₹', USD: '$', AED: 'AED ', EUR: '€', GBP: '£',
};

const CYCLE_LABELS: Record<string, string> = {
  monthly: 'Monthly', quarterly: 'Quarterly', half_yearly: 'Half Yearly',
  annual: 'Yearly', biennial: 'Biennial', triennial: 'Triennial', one_time: 'One Time',
};

/**
 * Formats the "Subscription Validity" meta line for quotes/PDFs/emails.
 *   Named cycle (not one_time) → "Monthly (28/07/2026 to 27/08/2026)"
 *   one_time / no cycle + dates → "30 days (28/07/2026 to 27/08/2026)"
 */
function formatValidityLabel(
  cycle: string | null | undefined,
  startDate: Date | null | undefined,
  endDate: Date | null | undefined,
  fmtDate: (d: Date) => string,
): string {
  const dateRange = startDate && endDate ? `(${fmtDate(startDate)} to ${fmtDate(endDate)})` : '';
  if (cycle && cycle !== 'one_time') {
    const label = CYCLE_LABELS[cycle] ?? cycle;
    return dateRange ? `${label} ${dateRange}` : label;
  }
  if (startDate && endDate) {
    const days = Math.round((endDate.getTime() - startDate.getTime()) / 86400000);
    return `${days} days${dateRange ? ` ${dateRange}` : ''}`;
  }
  return cycle ? (CYCLE_LABELS[cycle] ?? cycle) : '';
}

@Injectable()
export class QuickQuotesService {
  private readonly logger = new Logger(QuickQuotesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly auditLogs: AuditLogsService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly settings: SettingsService,
    private readonly zoho: ZohoService,
  ) {}

  // ------------------------------------------------------------------
  // List
  // ------------------------------------------------------------------
  async list(params: { status?: string; search?: string; customer_type?: string; page?: number; limit?: number }) {
    const { status, search, customer_type, page = 1, limit = 20 } = params;
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};
    if (status) where.status = status;
    if (customer_type) where.customerType = customer_type;
    if (search) {
      where.OR = [
        { quoteNumber: { contains: search, mode: 'insensitive' } },
        { zohoCustomerName: { contains: search, mode: 'insensitive' } },
        { lead: { companyName: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [quotes, total] = await Promise.all([
      this.prisma.quickQuote.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          lead: { select: { id: true, companyName: true, email: true } },
          targetOrganization: { select: { id: true, name: true } },
          _count: { select: { items: true } },
        },
      }),
      this.prisma.quickQuote.count({ where }),
    ]);

    return { quotes, total, page, limit };
  }

  // ------------------------------------------------------------------
  // Find one
  // ------------------------------------------------------------------
  async findOne(id: string) {
    const quote = await this.prisma.quickQuote.findUnique({
      where: { id },
      include: {
        items: { orderBy: { lineOrder: 'asc' } },
        lead: true,
        targetOrganization: { select: { id: true, name: true, zohoOrgId: true, dataCenter: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        revisionOf: { select: { id: true, quoteNumber: true } },
        revisions: { select: { id: true, quoteNumber: true, status: true, createdAt: true } },
      },
    });
    if (!quote) throw new NotFoundException(`Quote ${id} not found`);

    // Back-fill address for existing-customer quotes created before this feature
    if (quote.customerType === 'existing' && quote.zohoCustomerId && !quote.zohoCustomerMeta) {
      this.snapshotZohoCustomerMeta(quote.id, quote.targetOrganizationId, quote.zohoCustomerId).catch(() => {});
    }

    return quote;
  }

  // ------------------------------------------------------------------
  // Find by public token (unauthenticated)
  // ------------------------------------------------------------------
  async findByToken(token: string) {
    const quote = await this.prisma.quickQuote.findUnique({
      where: { publicToken: token },
      include: {
        items: { orderBy: { lineOrder: 'asc' } },
        lead: { select: { companyName: true, contactName: true, email: true, gstin: true } },
        targetOrganization: { select: { name: true } },
      },
    });
    if (!quote) throw new NotFoundException('Quote not found');
    if (quote.publicTokenExpiresAt && quote.publicTokenExpiresAt < new Date()) {
      throw new UnauthorizedException('Quote link has expired');
    }

    // Track view
    await this.prisma.quickQuote.update({
      where: { id: quote.id },
      data: {
        viewCount: { increment: 1 },
        viewedAt: quote.viewedAt ?? new Date(),
        status: quote.status === 'Sent' ? 'Viewed' : quote.status,
      },
    });

    return quote;
  }

  // ------------------------------------------------------------------
  // Create
  // ------------------------------------------------------------------
  async create(dto: CreateQuickQuoteDto, user: AuthUser) {
    const userId = user.id;
    this.validateCustomerFields(dto);

    const validityDays = dto.validity_days ?? 15;
    // Expiry: user-provided date > calculated from validity_days
    let expiryDate: Date;
    if (dto.expiry_date) {
      expiryDate = new Date(dto.expiry_date);
    } else {
      expiryDate = new Date();
      expiryDate.setDate(expiryDate.getDate() + validityDays);
    }
    const quoteDate = dto.quote_date ? new Date(dto.quote_date) : new Date();

    let quoteNumber = dto.quote_number;
    if (!quoteNumber) {
      quoteNumber = await this.settings.generateNumber(
        dto.target_organization_id,
        'quote',
        quoteDate,
      );
    }

    // Compute line totals
    const { items: itemDtos, subtotal, discountAmount, taxAmount, totalAmount } = this.computeTotals(dto);

    const baseData = {
      customerType: dto.customer_type,
      leadId: dto.lead_id,
      zohoCustomerId: dto.zoho_customer_id,
      zohoCustomerName: dto.zoho_customer_name,
      targetOrganizationId: dto.target_organization_id,
      validityDays,
      quoteDate,
      expiryDate,
      subtotal,
      discountAmount,
      taxAmount,
      totalAmount,
      isIntraState: dto.is_intra_state,
      cgstRate: dto.cgst_rate,
      sgstRate: dto.sgst_rate,
      igstRate: dto.igst_rate,
      termsAndConditions: dto.terms_and_conditions,
      notesToCustomer: dto.notes_to_customer,
      internalNotes: dto.internal_notes,
      pdfTemplate: dto.pdf_template ?? null,
      createdByUserId: userId,
      ...(dto.quote_reference && { metadata: { reference: dto.quote_reference } }),
      quoteNumber,
      items: { create: itemDtos },
    };

    const quote = await this.prisma.quickQuote.create({
      data: baseData,
      include: { items: { orderBy: { lineOrder: 'asc' } } },
    });

    // A quote now exists for this lead → move it to "Quoted" (guarded so we never
    // downgrade a lead that's already further along: Negotiating/Won/Lost/Archived).
    if (quote.leadId) {
      await this.prisma.lead.updateMany({
        where: { id: quote.leadId, status: { in: ['New', 'Contacted'] } },
        data: { status: 'Quoted' },
      });
    }

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: quote.id,
      action: 'create',
      changeSummary: `Quote ${quote.quoteNumber} created for customer type ${quote.customerType}`,
      newValue: quote,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    this.logger.log(`Created quote ${quote.quoteNumber} (${dto.customer_type})`);

    // Snapshot address/GSTIN from ZohoCache for existing-customer quotes (fire-and-forget)
    if (quote.customerType === 'existing' && quote.zohoCustomerId) {
      this.snapshotZohoCustomerMeta(quote.id, dto.target_organization_id, quote.zohoCustomerId).catch(() => {});
    }

    return quote;
  }

  // ------------------------------------------------------------------
  // Update (Draft, or Sent/Viewed being revised in place)
  // ------------------------------------------------------------------
  async update(id: string, dto: UpdateQuickQuoteDto, user: AuthUser) {
    const existing = await this.findOne(id);
    // Sent/Viewed quotes are editable so a customer-requested revision can be made
    // in place — status, publicToken and sentAt are preserved (the existing link
    // serves the revised content; the user re-sends). Accepted/Rejected/Expired/
    // Pushed quotes stay locked.
    if (!['Draft', 'Sent', 'Viewed'].includes(existing.status)) {
      throw new BadRequestException(`Only Draft, Sent or Viewed quotes can be edited (current: ${existing.status})`);
    }

    const validityDays = dto.validity_days ?? existing.validityDays;
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + validityDays);

    // If items provided, replace all
    if (dto.items) {
      await this.prisma.quickQuoteItem.deleteMany({ where: { quickQuoteId: id } });
    }

    const { items: itemDtos, subtotal, discountAmount, taxAmount, totalAmount } = dto.items
      ? this.computeTotals(dto as CreateQuickQuoteDto)
      : { items: [], subtotal: existing.subtotal, discountAmount: existing.discountAmount, taxAmount: existing.taxAmount, totalAmount: existing.totalAmount };

    const quote = await this.prisma.quickQuote.update({
      where: { id },
      data: {
        validityDays,
        expiryDate,
        subtotal,
        discountAmount,
        taxAmount,
        totalAmount,
        ...(dto.is_intra_state !== undefined && { isIntraState: dto.is_intra_state }),
        ...(dto.cgst_rate !== undefined && { cgstRate: dto.cgst_rate }),
        ...(dto.sgst_rate !== undefined && { sgstRate: dto.sgst_rate }),
        ...(dto.igst_rate !== undefined && { igstRate: dto.igst_rate }),
        ...(dto.terms_and_conditions !== undefined && { termsAndConditions: dto.terms_and_conditions }),
        ...(dto.notes_to_customer !== undefined && { notesToCustomer: dto.notes_to_customer }),
        ...(dto.internal_notes !== undefined && { internalNotes: dto.internal_notes }),
        ...(dto.pdf_template !== undefined && { pdfTemplate: dto.pdf_template }),
      },
    });

    if (dto.items && itemDtos.length > 0) {
      await this.prisma.quickQuoteItem.createMany({
        data: itemDtos.map((item) => ({ ...item, quickQuoteId: id })),
      });
    }

    const updated = await this.findOne(id);

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: id,
      action: 'update',
      changeSummary: `Quote ${existing.quoteNumber} updated`,
      newValue: updated,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    return updated;
  }

  // ------------------------------------------------------------------
  // Send (generates public token for Mode B leads)
  // ------------------------------------------------------------------
  async send(id: string, dto: SendQuoteDto, user: AuthUser) {
    const quote = await this.findOne(id);
    // 'Sent' is allowed for resend (now that send actually emails the quote).
    if (!['Draft', 'Sent', 'Viewed'].includes(quote.status)) {
      throw new BadRequestException(`Cannot send quote in status: ${quote.status}`);
    }

    // Reuse the existing public token on resend so links already shared stay
    // valid; only the expiry window is refreshed. First send generates one.
    const publicToken = quote.publicToken ?? randomBytes(48).toString('hex');
    const tokenExpiry = new Date();
    tokenExpiry.setDate(tokenExpiry.getDate() + quote.validityDays);

    const updated = await this.prisma.quickQuote.update({
      where: { id },
      data: {
        status: 'Sent',
        sentAt: new Date(),
        publicToken,
        publicTokenExpiresAt: tokenExpiry,
      },
    });

    // Email the quote (quote_sent template) only when a recipient was explicitly given —
    // the UI prefills the lead's email; omitting it means "generate link only".
    // The token is persisted before mailing so the link in the email is always live;
    // an email failure is reported back (emailError) instead of failing the whole send.
    const recipient = dto.recipient_email?.trim() || null;
    let emailSent = false;
    let emailError: string | null = null;

    if (recipient) {
      // Generate the quote PDF to attach — best-effort: a PDF failure must not
      // block the email (the quote sheet is also inline in the HTML body).
      let attachments: Array<{ filename: string; content: string; type?: string }> | undefined;
      try {
        const pdf = await this.buildQuotePdf(quote, tokenExpiry);
        attachments = [{ filename: `${quote.quoteNumber}.pdf`, content: pdf.toString('base64'), type: 'application/pdf' }];
      } catch (err) {
        this.logger.warn(`Quote ${quote.quoteNumber} PDF attachment skipped: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const { subject, cover } = await this.resolveQuoteEmail(quote, tokenExpiry, dto.message);
        await this.email.send({
          to: recipient,
          subject,
          html: await this.buildQuoteEmailHtml(quote, tokenExpiry, cover),
          organizationId: quote.targetOrganizationId,
          attachments,
        });
        emailSent = true;
      } catch (err) {
        emailError = err instanceof Error ? err.message : String(err);
        this.logger.error(`Quote ${quote.quoteNumber} email to ${recipient} failed: ${emailError}`);
      }
    }

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: id,
      action: 'update',
      changeSummary: `Quote ${quote.quoteNumber} sent to ${recipient || 'recipient'}`,
      newValue: updated,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    this.logger.log(
      `Quote ${quote.quoteNumber} sent — token generated${emailSent ? `, emailed to ${recipient}` : ''}`,
    );
    return {
      quote: updated,
      public_url: `/quotes/public/${publicToken}`,
      token: publicToken,
      emailSent,
      emailTo: emailSent ? recipient : null,
      emailError,
    };
  }

  /**
   * Email-client-safe (inline CSS, table-layout) rendering of the quote as a
  // ------------------------------------------------------------------
  // Customer meta helpers (Existing-customer address snapshot)
  // ------------------------------------------------------------------

  /**
   * Resolves Bill-To address data for existing-customer quotes.
   * First checks the snapshot stored at creation time (`zohoCustomerMeta`),
   * then falls back to a ZohoCache lookup for older quotes without a snapshot.
   * Returns null for Lead-type quotes (address lives on `quote.lead`).
   */
  private async resolveZohoCustomerMeta(
    quote: Awaited<ReturnType<QuickQuotesService['findOne']>>,
  ): Promise<Record<string, unknown> | null> {
    if (quote.customerType !== 'existing') return null;

    const snapshot = (quote.zohoCustomerMeta as Record<string, unknown> | null) ?? null;
    if (snapshot) return snapshot;

    if (!quote.zohoCustomerId) return null;

    // Fallback: live ZohoCache lookup (for quotes created before this feature)
    const cache = await this.prisma.zohoCache.findUnique({
      where: {
        uq_zoho_cache_entity: {
          organizationId: quote.targetOrganizationId,
          entityType: 'customer',
          zohoId: quote.zohoCustomerId,
        },
      },
      select: { email: true, phone: true, gstin: true, extra: true },
    });
    if (!cache) return null;

    const extra = (cache.extra ?? {}) as Record<string, unknown>;
    return {
      email: cache.email ?? undefined,
      phone: cache.phone ?? undefined,
      gstin: cache.gstin ?? undefined,
      billing_address: extra.billing_address ?? undefined,
    };
  }

  /**
   * Snapshots ZohoCache address data into `zohoCustomerMeta` on the quote.
   * Called fire-and-forget after quote creation for existing-customer quotes.
   */
  private async snapshotZohoCustomerMeta(
    quoteId: string,
    orgId: string,
    zohoId: string,
  ): Promise<void> {
    try {
      // fetchContactFull does a live Zoho API call when billing_address is
      // missing from cache (list-sync doesn't include it; full-contact does).
      const contact = await this.zoho.fetchContactFull(orgId, zohoId);
      if (!contact) return;

      const meta: Record<string, unknown> = {};
      if (contact.email)           meta.email           = contact.email;
      if (contact.phone)           meta.phone           = contact.phone;
      if (contact.gstin)           meta.gstin           = contact.gstin;
      if (contact.billing_address) meta.billing_address = contact.billing_address;

      if (Object.keys(meta).length > 0) {
        await this.prisma.quickQuote.update({
          where: { id: quoteId },
          data: { zohoCustomerMeta: meta as Prisma.InputJsonValue },
        });
      }
    } catch (err) {
      this.logger.warn(`Customer meta snapshot failed for quote ${quoteId}: ${String(err)}`);
    }
  }

  // ------------------------------------------------------------------

  /**
   * PDF-like page: greeting on the grey backdrop, a white A4-style sheet
   * (org header · BILL TO · items · totals · terms — mirrors the print page),
   * then the sign-off below the sheet. No links/buttons in the mail — the
   * quote is accepted manually in the app (user decision, 2026-07-15).
   */
  /** Greeting/intro the customer sees above the quote sheet. Editable at send time. */
  private defaultCoverMessage(greetName: string, tokenExpiry: Date): string {
    const fmtDate = (d: Date) =>
      `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    return (
      `Dear ${greetName},\n\n` +
      `Thank you for your interest. Please review your quotation below — valid until ${fmtDate(tokenExpiry)}.`
    );
  }

  private greetNameFor(quote: Awaited<ReturnType<QuickQuotesService['findOne']>>): string {
    return quote.lead?.contactName || quote.lead?.companyName || quote.zohoCustomerName || 'Customer';
  }

  /** Substitute {{placeholder}} tokens; unknown tokens are left intact. */
  private renderPlaceholders(str: string, vars: Record<string, string>): string {
    return str.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars[k] ?? `{{${k}}}`);
  }

  /** Values available to the quote email template placeholders. */
  private quoteTemplateVars(
    quote: Awaited<ReturnType<QuickQuotesService['findOne']>>,
    tokenExpiry: Date,
  ): Record<string, string> {
    const symbol = CURRENCY_SYMBOLS[quote.currency] ?? `${quote.currency} `;
    const money = (v: unknown) =>
      `${symbol}${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const fmtDate = (d: Date) =>
      `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    const orgName = quote.targetOrganization?.name ?? 'Excel Technologies';
    return {
      customer_name: this.greetNameFor(quote),
      quote_number: quote.quoteNumber,
      validity_date: fmtDate(tokenExpiry),
      lead_for: quote.lead?.leadFor ?? '',
      subtotal: money(quote.subtotal),
      tax_amount: money(quote.taxAmount),
      total_amount: money(quote.totalAmount),
      sender_name: quote.createdBy?.name ?? orgName,
      company_name: orgName,
    };
  }

  /**
   * Loads the editable `quote_sent` template (cover message + subject) that drives
   * the quote email. Falls back to built-in defaults when the row is missing/empty.
   */
  private async loadQuoteSentTemplate(): Promise<{ subject: string; body: string }> {
    const tpl = await this.prisma.emailTemplate.findFirst({
      where: { templateKey: 'quote_sent', organizationId: null, language: 'en', isActive: true },
      select: { subject: true, bodyHtml: true },
    });
    return {
      subject: tpl?.subject?.trim() || 'Your quote {{quote_number}} from {{company_name}}',
      body:
        tpl?.bodyHtml?.trim() ||
        'Dear {{customer_name}},\n\nThank you for your interest. Please review your quotation {{quote_number}} below — valid until {{validity_date}}.',
    };
  }

  /**
   * Resolves subject + cover message for a quote email from the `quote_sent`
   * template, substituting placeholders with this quote's values. A per-send
   * `message` override (from the Send dialog) replaces the template body but is
   * still placeholder-substituted, so {{...}} works in the override too.
   */
  private async resolveQuoteEmail(
    quote: Awaited<ReturnType<QuickQuotesService['findOne']>>,
    tokenExpiry: Date,
    message?: string,
  ): Promise<{ subject: string; cover: string; defaultMessage: string }> {
    const vars = this.quoteTemplateVars(quote, tokenExpiry);
    const template = await this.loadQuoteSentTemplate();
    return {
      subject: this.renderPlaceholders(template.subject, vars),
      cover: this.renderPlaceholders(message?.trim() || template.body, vars),
      // Textarea prefill = the template rendered with this quote's real values.
      defaultMessage: this.renderPlaceholders(template.body, vars),
    };
  }

  /**
   * Renders the full quote email HTML for a given (optional) cover message so the
   * Send-Quote dialog can show an exact preview and prefill the editable message.
   * Uses the same validity window the real send would (validityDays from now).
   */
  async emailPreview(id: string, message?: string) {
    const quote = await this.findOne(id);
    const tokenExpiry = new Date();
    tokenExpiry.setDate(tokenExpiry.getDate() + quote.validityDays);
    const { subject, cover, defaultMessage } = await this.resolveQuoteEmail(quote, tokenExpiry, message);
    const html = await this.buildQuoteEmailHtml(quote, tokenExpiry, cover);
    return { defaultMessage, subject, html };
  }

  private async buildQuoteEmailHtml(
    quote: Awaited<ReturnType<QuickQuotesService['findOne']>>,
    tokenExpiry: Date,
    coverMessage?: string,
  ): Promise<string> {
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    // Zero-width spaces after dots / around @ so Gmail/Outlook don't auto-link
    // domains and email addresses in the mail (user wants plain text only).
    const noAutoLink = (s: string) => esc(s).replace(/\./g, '.​').replace(/@/g, '​@​');
    const symbol = CURRENCY_SYMBOLS[quote.currency] ?? `${quote.currency} `;
    const money = (v: unknown) =>
      `${symbol}${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const fmtDate = (d: Date) =>
      `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

    const orgName = quote.targetOrganization?.name ?? 'Excel Technologies';
    const greetName = this.greetNameFor(quote);
    const billToName = quote.lead?.companyName || quote.zohoCustomerName || 'Customer';

    // Address / GSTIN for existing-customer quotes
    const isExisting  = quote.customerType === 'existing';
    const zohoMeta    = await this.resolveZohoCustomerMeta(quote);
    const metaEmail   = isExisting ? ((zohoMeta?.email  as string | null) ?? null) : null;
    const metaGstin   = isExisting ? ((zohoMeta?.gstin  as string | null) ?? null) : null;
    const addr        = (zohoMeta?.billing_address as Record<string, unknown> | null) ?? null;
    const addrLine1   = (addr?.address  as string | null) ?? null;
    const addrLine2   = (addr?.street2  as string | null) ?? null;
    const cityStateZip = [addr?.city, addr?.state, addr?.zip].filter(Boolean).join(', ') || null;
    const addrCountry  = ((addr?.country as string || '') !== 'India' ? (addr?.country as string || '') : '') || null;

    const billToLocation = [quote.lead?.city, quote.lead?.state].filter(Boolean).join(', ');

    // Items table: # | Item | Qty | Rate | Amount (no tax/discount columns — per user)
    const cellR = 'padding:10px 8px;font-size:13px;color:#475569;text-align:right;border-bottom:1px solid #f1f5f9;vertical-align:top';
    const itemRows = quote.items.map((item, i) => {
      // Bulk-domains line → compact "Domains (N): a, b, c +N-3 more"
      const domainList = (item.domainList as Array<{ domain: string; qty?: number }> | null) ?? null;
      const domainLine = domainList && domainList.length > 1
        ? `<div style="font-size:11px;color:#64748b;margin-top:4px">Domains (${domainList.length}): <span style="color:#1e293b">${
            noAutoLink(domainList.slice(0, 3).map((d) => d.domain).join(', '))
          }${domainList.length > 3 ? ` +${domainList.length - 3} more (see annexure/details)` : ''}</span></div>`
        : item.primaryDomain
          ? `<div style="font-size:11px;color:#64748b;margin-top:4px">Domain Name: <span style="color:#1e293b">${noAutoLink(item.primaryDomain)}</span></div>`
          : '';
      return `
      <tr>
        <td style="padding:10px 8px 10px 0;font-size:12px;color:#94a3b8;border-bottom:1px solid #f1f5f9;vertical-align:top">${i + 1}</td>
        <td style="padding:10px 8px;font-size:13px;color:#1e293b;border-bottom:1px solid #f1f5f9;vertical-align:top">
          <strong>${esc(item.itemName)}</strong>
          ${item.itemDescription
            ? `<div style="font-size:11px;color:#64748b;white-space:pre-wrap;margin-top:3px">${noAutoLink(item.itemDescription)}</div>`
            : ''}
          ${domainLine}
          ${item.isSubscription && (item.billingCycle || (item.serviceStartDate && item.serviceEndDate))
            ? `<div style="font-size:11px;color:#64748b;margin-top:1px">Subscription Validity: <span style="color:#1e293b">${esc(formatValidityLabel(item.billingCycle, item.serviceStartDate, item.serviceEndDate, fmtDate))}</span></div>`
            : ''}
        </td>
        <td style="${cellR}">${Number(item.quantity)}</td>
        <td style="${cellR}">${money(item.unitPrice)}</td>
        <td style="${cellR};color:#1e293b;font-weight:bold">${money(item.lineTotal)}</td>
      </tr>`;
    }).join('');

    const totalRow = (label: string, value: string, bold = false) => `
      <tr>
        <td style="padding:3px 8px;font-size:${bold ? '15px' : '13px'};color:${bold ? '#1e293b' : '#64748b'};${bold ? 'font-weight:bold;border-top:2px solid #e2e8f0;padding-top:8px' : ''}">${label}</td>
        <td style="padding:3px 8px;font-size:${bold ? '15px' : '13px'};color:${bold ? '#1e293b' : '#64748b'};text-align:right;${bold ? 'font-weight:bold;border-top:2px solid #e2e8f0;padding-top:8px' : ''}">${value}</td>
      </tr>`;

    const th = 'padding:8px;font-size:11px;color:#64748b;font-weight:bold;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;text-align:right';
    const label = 'font-size:10px;color:#94a3b8;font-weight:bold;text-transform:uppercase;letter-spacing:1px';

    return `
<div style="background:#eef2f7;padding:28px 12px;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:660px;margin:0 auto">

    <!-- Cover message (editable; on the grey backdrop, above the sheet) -->
    <tr><td style="padding:0 6px 18px">
      ${(coverMessage?.trim() || this.defaultCoverMessage(greetName, tokenExpiry))
        .split(/\n{2,}/)
        .map((para, i) =>
          `<p style="margin:0 0 ${i === 0 ? '8' : '0'}px;font-size:${i === 0 ? '14' : '13'}px;color:${i === 0 ? '#334155' : '#64748b'}">${esc(para).replace(/\n/g, '<br>')}</p>`,
        )
        .join('')}
    </td></tr>

    <!-- White PDF-like sheet -->
    <tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:4px;padding:36px 40px">

      <!-- Sheet header -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #e2e8f0;padding-bottom:16px"><tr>
        <td style="padding-bottom:16px">
          <div style="font-size:20px;font-weight:bold;color:#0f172a">${esc(orgName)}</div>
          <div style="font-size:12px;color:#64748b;margin-top:2px">Quotation</div>
        </td>
        <td style="text-align:right;padding-bottom:16px;vertical-align:top">
          <div style="font-family:monospace;font-size:14px;font-weight:bold;color:#1e293b">${esc(quote.quoteNumber)}</div>
          <div style="font-size:12px;color:#64748b;margin-top:2px">Date: ${fmtDate(new Date(quote.quoteDate))}</div>
          <div style="font-size:12px;color:#64748b">Valid till: ${fmtDate(tokenExpiry)}</div>
        </td>
      </tr></table>

      <!-- Bill To -->
      <div style="padding:18px 0">
        <div style="${label};margin-bottom:5px">Bill To</div>
        <div style="font-size:14px;font-weight:bold;color:#1e293b">${esc(billToName)}</div>
        ${!isExisting && quote.lead?.contactName ? `<div style="font-size:13px;color:#475569">${esc(quote.lead.contactName)}</div>` : ''}
        ${(quote.lead?.email || metaEmail) ? `<div style="font-size:13px;color:#475569">${noAutoLink(quote.lead?.email || metaEmail!)}</div>` : ''}
        ${isExisting ? [addrLine1, addrLine2, cityStateZip, addrCountry].filter(Boolean).map((l) => `<div style="font-size:13px;color:#475569">${esc(l!)}</div>`).join('') : (billToLocation ? `<div style="font-size:13px;color:#475569">${esc(billToLocation)}</div>` : '')}
        ${(quote.lead?.gstin || metaGstin) ? `<div style="font-size:11px;font-family:monospace;color:#64748b;margin-top:2px">GSTIN: ${esc(quote.lead?.gstin || metaGstin!)}</div>` : ''}
      </div>

      <!-- Items -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <th style="${th};text-align:left;width:22px">#</th>
          <th style="${th};text-align:left">Item</th>
          <th style="${th};width:48px">Qty</th>
          <th style="${th};width:90px">Rate</th>
          <th style="${th};width:100px">Amount</th>
        </tr>
        ${itemRows}
      </table>

      <!-- Totals -->
      <table role="presentation" cellpadding="0" cellspacing="0" align="right" style="margin-top:14px;width:250px">
        ${totalRow('Subtotal', money(quote.subtotal))}
        ${Number(quote.discountAmount) > 0 ? totalRow('Discount', `-${money(quote.discountAmount)}`) : ''}
        ${totalRow('Tax', money(quote.taxAmount))}
        ${totalRow('Total', money(quote.totalAmount), true)}
      </table>
      <div style="clear:both"></div>

      ${quote.notesToCustomer ? `
      <div style="margin-top:26px">
        <div style="${label};margin-bottom:5px">Notes</div>
        <div style="font-size:12px;color:#64748b;white-space:pre-wrap">${esc(quote.notesToCustomer)}</div>
      </div>` : ''}

      ${quote.termsAndConditions ? `
      <div style="margin-top:22px">
        <div style="${label};margin-bottom:5px">Terms &amp; Conditions</div>
        <div style="font-size:12px;color:#64748b;white-space:pre-wrap">${esc(quote.termsAndConditions)}</div>
      </div>` : ''}

    </td></tr>

    <!-- Sign-off below the white area -->
    <tr><td style="padding:20px 6px 4px">
      <p style="margin:0;font-size:13px;color:#475569">
        Regards,<br>
        <strong>${esc(quote.createdBy?.name ?? orgName)}</strong><br>
        ${esc(orgName)}
      </p>
    </td></tr>

  </table>
</div>`;
  }

  /**
   * Render the quote as a PDF (pdf-lib) for the SendGrid email attachment.
   * A quick quote is app-native (no Zoho estimate at send time), so there is no
   * Zoho PDF to fetch — we draw the same content as the print page / email sheet.
   *
   * NOTE: uses the Helvetica standard font (WinAnsi) — non-Latin-1 characters
   * (e.g. Devanagari in notes/terms) are stripped, and money uses the ISO
   * currency code (₹/other symbols aren't WinAnsi-encodable). Good enough for a
   * transactional attachment; embed a Unicode font later if Hindi text is needed.
   */
  private async buildQuotePdf(
    quote: Awaited<ReturnType<QuickQuotesService['findOne']>>,
    tokenExpiry: Date,
  ): Promise<Buffer> {
    // Strip characters WinAnsi/Helvetica can't encode (keeps Latin-1, drops the rest).
    const sane = (s: unknown) => String(s ?? '').replace(/[^\x20-\xFF]/g, '').replace(/[\x80-\x9F]/g, '');
    const money = (v: unknown) =>
      `${quote.currency} ${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    // fmtDate is reassigned below after ov.dateFormat is known
    let fmtDate = (d: Date) =>
      `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

    // PDF branding (Settings → PDF Branding) — logo/signature are base64
    // data-URLs; the address fields feed the footer.
    const branding = await this.prisma.orgSettings.findUnique({
      where: { organizationId: quote.targetOrganizationId },
      select: {
        logoUrl: true, signatureImageUrl: true, legalName: true, displayName: true,
        brandColor: true, pdfWatermark: true, pdfTemplate: true,
        addressLine1: true, addressLine2: true, city: true, state: true,
        postalCode: true, country: true, phone: true, email: true, website: true, gstin: true,
        bankName: true, bankAccountNumber: true, bankIfsc: true, bankAccountHolder: true,
        settingsOverrides: true,
      },
    });

    // Parse settingsOverrides — all flags default to true (opt-out model)
    const rawOv = (branding?.settingsOverrides ?? {}) as Record<string, unknown>;
    const ov = {
      pdfTemplate:         (quote.pdfTemplate as string | null) ?? (branding?.pdfTemplate as string) ?? 'classic',
      logoSize:            (rawOv.logoSize as string)      ?? 'md',
      logoAlignment:       (rawOv.logoAlignment as string) ?? 'left',
      showCompanyName:     rawOv.showCompanyName     !== false,
      signatureSize:       (rawOv.signatureSize as string) ?? 'md',
      showSignatureSection:rawOv.showSignatureSection !== false,
      fontFamily:          (rawOv.fontFamily as string)    ?? 'sans',
      documentTitle:       (rawOv.documentTitle as string) || 'QUOTATION',
      dateFormat:          (rawOv.dateFormat as string)    ?? 'dd/mm/yyyy',
      showBillToGstin:     rawOv.showBillToGstin     !== false,
      showBillToEmail:     rawOv.showBillToEmail      !== false,
      showBillToLocation:  rawOv.showBillToLocation   !== false,
      showItemDescription: rawOv.showItemDescription  !== false,
      showBillingMeta:     rawOv.showBillingMeta      !== false,
      showQtyColumn:            rawOv.showQtyColumn            !== false,
      showRateColumn:           rawOv.showRateColumn           !== false,
      showTableHorizontalLines: rawOv.showTableHorizontalLines !== false,
      showTableVerticalLines:   rawOv.showTableVerticalLines   === true,
      showSubtotalRow:          rawOv.showSubtotalRow          !== false,
      showGstRow:          rawOv.showGstRow           !== false,
      showDiscountRow:     rawOv.showDiscountRow      !== false,
      showPayToSection:    rawOv.showPayToSection     !== false,
      showTermsSection:    rawOv.showTermsSection     !== false,
      showNotesSection:    rawOv.showNotesSection     !== false,
      // Label customizations
      billToLabel:       (rawOv.billToLabel as string)       || 'BILL TO',
      payToLabel:        (rawOv.payToLabel as string)        || 'PAY TO',
      itemColumnLabel:   (rawOv.itemColumnLabel as string)   || 'ITEM',
      qtyColumnLabel:    (rawOv.qtyColumnLabel as string)    || 'QTY',
      rateColumnLabel:   (rawOv.rateColumnLabel as string)   || 'RATE',
      amountColumnLabel: (rawOv.amountColumnLabel as string) || 'AMOUNT',
      subtotalLabel:     (rawOv.subtotalLabel as string)     || 'Subtotal',
      discountLabel:     (rawOv.discountLabel as string)     || 'Discount',
      taxLabel:          (rawOv.taxLabel as string)          || 'Tax',
      totalLabel:        (rawOv.totalLabel as string)        || 'Total',
      termsLabel:        (rawOv.termsLabel as string)        || 'TERMS & CONDITIONS',
      notesLabel:        (rawOv.notesLabel as string)        || 'NOTES',
      signatureLabel:    (rawOv.signatureLabel as string)    || 'Authorised Signatory',
      quoteNumberLabel:  (rawOv.quoteNumberLabel as string)  || 'Quote No.',
      dateLabel:         (rawOv.dateLabel as string)          || 'Date',
      validTillLabel:    (rawOv.validTillLabel as string)     || 'Valid Till',
    };

    // Apply date format from overrides
    if (ov.dateFormat === 'dd-mmm-yyyy') {
      fmtDate = (d: Date) => sane(d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }));
    }

    // Logo/signature max heights (px)
    const LOGO_H: Record<string, number> = { sm: 30, md: 46, lg: 70 };
    const SIG_H:  Record<string, number> = { sm: 30, md: 46, lg: 65 };
    const logoMaxH = LOGO_H[ov.logoSize] ?? 46;
    const sigMaxH  = SIG_H[ov.signatureSize] ?? 46;

    const doc = await PDFDocument.create();
    const fontPair = ov.fontFamily === 'serif'
      ? [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold]
      : ov.fontFamily === 'mono'
        ? [StandardFonts.Courier, StandardFonts.CourierBold]
        : [StandardFonts.Helvetica, StandardFonts.HelveticaBold];
    const font = await doc.embedFont(fontPair[0]);
    const bold = await doc.embedFont(fontPair[1]);

    // Embed a base64 data-URL image (PNG/JPEG only — pdf-lib can't do SVG/WebP).
    const embedImage = async (dataUrl?: string | null) => {
      if (!dataUrl) return null;
      const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl.trim());
      if (!m) return null;
      const mime = m[1].toLowerCase();
      const bytes = Buffer.from(m[2], 'base64');
      try {
        if (mime.includes('png')) return await doc.embedPng(bytes);
        if (mime.includes('jpeg') || mime.includes('jpg')) return await doc.embedJpg(bytes);
      } catch { /* corrupt/unsupported → skip */ }
      return null; // svg / webp unsupported
    };

    const A4 = { w: 595.28, h: 841.89 };
    const M = 50;                        // margin
    const RIGHT = A4.w - M;
    const dark = rgb(0.06, 0.09, 0.16);
    const grey = rgb(0.4, 0.45, 0.5);
    const line = rgb(0.88, 0.9, 0.93);
    const tint = rgb(0.972, 0.98, 0.988);

    // Brand color (Settings → PDF Branding) + a readable on-brand text color.
    const hexM = /^#?([0-9a-f]{6})$/i.exec((branding?.brandColor ?? '').trim());
    const bn = hexM ? parseInt(hexM[1], 16) : 0x1f2937;
    const bcR = ((bn >> 16) & 255) / 255, bcG = ((bn >> 8) & 255) / 255, bcB = (bn & 255) / 255;
    const brand = rgb(bcR, bcG, bcB);
    const onBrand = (0.299 * bcR + 0.587 * bcG + 0.114 * bcB) > 0.63 ? dark : rgb(1, 1, 1);

    // Per-page decoration: brand accent bar on top + optional diagonal watermark.
    const decorate = (p: PDFPage) => {
      p.drawRectangle({ x: 0, y: A4.h - 8, width: A4.w, height: 8, color: brand });
      const wm = branding?.pdfWatermark?.trim();
      if (wm) {
        p.drawText(sane(wm.toUpperCase()), {
          x: 120, y: 230, size: 84, font: bold, color: grey, opacity: 0.07, rotate: degrees(38),
        });
      }
    };

    const orgName = quote.targetOrganization?.name ?? 'Excel Technologies';

    let page: PDFPage = doc.addPage([A4.w, A4.h]);
    decorate(page);
    let y = A4.h - M;

    // Compute footer content upfront so we can reserve space at the bottom of every page
    // and draw it at a fixed absolute position (never pushed to a new page by ensure()).
    // 3-line compact footer: Company | Address + GSTIN | Contact + Website
    const _addrFull = [
      [branding?.addressLine1, branding?.addressLine2].filter(Boolean).join(', '),
      [branding?.city, branding?.state, branding?.postalCode].filter(Boolean).join(', ')
        + (branding?.country && branding.country !== 'India' ? `, ${branding.country}` : ''),
    ].filter(Boolean).join(', ');
    const footerLines = [
      branding?.legalName || branding?.displayName || orgName,
      [_addrFull, branding?.gstin ? `GSTIN: ${branding.gstin}` : ''].filter(Boolean).join('  |  '),
      [branding?.phone && `Ph: ${branding.phone}`, branding?.email, branding?.website].filter(Boolean).join('  ·  '),
    ].map((l) => l.trim()).filter(Boolean);
    const footerH = footerLines.length > 1 ? footerLines.length * 10 + 10 : 0;
    // Content must stay above this Y; footer zone lives between M and M+footerH
    const CONTENT_BOTTOM = M + footerH;

    const ensure = (needed: number) => {
      if (y - needed < CONTENT_BOTTOM) { page = doc.addPage([A4.w, A4.h]); decorate(page); y = A4.h - M; }
    };
    const text = (s: string, x: number, size: number, f: PDFFont = font, color = dark) =>
      page.drawText(sane(s), { x, y, size, font: f, color });
    const textR = (s: string, xRight: number, size: number, f: PDFFont = font, color = dark) => {
      const str = sane(s);
      page.drawText(str, { x: xRight - f.widthOfTextAtSize(str, size), y, size, font: f, color });
    };
    const hr = () => { page.drawLine({ start: { x: M, y }, end: { x: RIGHT, y }, thickness: 1, color: line }); };
    const textC = (s: string, size: number, f: PDFFont = font, color = dark) => {
      // pdf-lib has no letter-spacing option → fake tracking by joining with thin spaces.
      const str = sane(s);
      const w = f.widthOfTextAtSize(str, size);
      page.drawText(str, { x: (A4.w - w) / 2, y, size, font: f, color });
    };
    const wrap = (s: string, f: PDFFont, size: number, maxW: number): string[] => {
      const words = sane(s).split(/\s+/).filter(Boolean);
      const lines: string[] = [];
      let cur = '';
      for (const w of words) {
        const next = cur ? `${cur} ${w}` : w;
        if (f.widthOfTextAtSize(next, size) > maxW && cur) { lines.push(cur); cur = w; }
        else cur = next;
      }
      if (cur) lines.push(cur);
      return lines.length ? lines : [''];
    };

    const logo = await embedImage(branding?.logoUrl);

    // --- Header (template-specific) ---
    const drawAt = (s: string, x: number, yy: number, size: number, f: PDFFont, color = dark) => {
      page.drawText(sane(s), { x, y: yy, size, font: f, color });
    };
    const drawRightAt = (s: string, yy: number, size: number, f: PDFFont, color = dark) => {
      const str = sane(s);
      page.drawText(str, { x: RIGHT - f.widthOfTextAtSize(str, size), y: yy, size, font: f, color });
    };

    if (ov.pdfTemplate === 'modern') {
      // Modern: full-width brand color header band
      const bandH = 56;
      page.drawRectangle({ x: 0, y: A4.h - 8 - bandH, width: A4.w, height: bandH, color: brand });
      if (logo) {
        const scale = Math.min(140 / logo.width, 36 / logo.height, 1);
        const lw = logo.width * scale, lh = logo.height * scale;
        page.drawImage(logo, { x: M, y: A4.h - 8 - bandH / 2 - lh / 2, width: lw, height: lh });
      } else if (ov.showCompanyName) {
        drawAt(orgName, M, A4.h - 8 - 32, 14, bold, onBrand);
      }
      const titleStr = sane(ov.documentTitle.toUpperCase());
      const titleW = bold.widthOfTextAtSize(titleStr, 18);
      drawAt(titleStr, RIGHT - titleW, A4.h - 8 - 32, 18, bold, onBrand);
      y = A4.h - 8 - bandH - 18;
      // Quote meta row below band
      const headerTop = y;
      drawAt(`${sane(ov.quoteNumberLabel)}: ${quote.quoteNumber}`, M, headerTop, 11, bold, brand);
      drawRightAt(`${sane(ov.dateLabel)}: ${fmtDate(new Date(quote.quoteDate))}`, headerTop, 10, font, grey);
      y -= 14;
      drawRightAt(`${sane(ov.validTillLabel)}: ${fmtDate(tokenExpiry)}`, y, 10, font, grey);
      y -= 20;
      hr();
      y -= 20;

    } else if (ov.pdfTemplate === 'minimal') {
      // Minimal: no fills, thin rules, large left-aligned title
      const headerTop = y;
      if (logo) {
        const scale = Math.min(200 / logo.width, logoMaxH / logo.height, 1);
        const lw = logo.width * scale, lh = logo.height * scale;
        page.drawImage(logo, { x: M, y: headerTop - lh, width: lw, height: lh });
        y = headerTop - lh - 10;
        if (ov.showCompanyName) { text(orgName, M, 11, font, grey); y -= 14; }
      } else {
        if (ov.showCompanyName) { text(orgName, M, 13, bold); y -= 16; }
      }
      drawRightAt(`${sane(ov.quoteNumberLabel)}: ${quote.quoteNumber}`, headerTop - 2, 11, bold, grey);
      drawRightAt(`${sane(ov.dateLabel)}: ${fmtDate(new Date(quote.quoteDate))}`, headerTop - 16, 9, font, grey);
      drawRightAt(`${sane(ov.validTillLabel)}: ${fmtDate(tokenExpiry)}`, headerTop - 28, 9, font, grey);
      y = Math.min(y, headerTop - 36);
      hr();
      y -= 14;
      text(sane(ov.documentTitle.toUpperCase()), M, 20, bold, brand);
      y -= 10;
      // brand accent line under title
      page.drawLine({ start: { x: M, y }, end: { x: M + bold.widthOfTextAtSize(sane(ov.documentTitle.toUpperCase()), 20), y }, thickness: 2, color: brand });
      y -= 20;

    } else if (ov.pdfTemplate === 'compact') {
      // Compact: 2-column dense header — company info left | document details right
      const headerTop = y;
      if (logo) {
        const scale = Math.min(120 / logo.width, 32 / logo.height, 1);
        const lw = logo.width * scale, lh = logo.height * scale;
        page.drawImage(logo, { x: M, y: headerTop - lh, width: lw, height: lh });
        y = headerTop - lh - 6;
      }
      if (ov.showCompanyName) { text(orgName, M, 11, bold); y -= 13; }
      const orgAddr = [branding?.addressLine1, branding?.city, branding?.state].filter(Boolean).join(', ');
      if (orgAddr) { text(orgAddr, M, 9, font, grey); y -= 11; }
      if (branding?.gstin) { text(`GSTIN: ${sane(branding.gstin)}`, M, 9, font, grey); y -= 11; }

      // Right side: document title + meta
      const titleStr = sane(ov.documentTitle.toUpperCase());
      drawRightAt(titleStr, headerTop - 2, 14, bold, brand);
      drawRightAt(`${sane(ov.quoteNumberLabel)}: ${quote.quoteNumber}`, headerTop - 18, 10, bold, grey);
      drawRightAt(`${sane(ov.dateLabel)}: ${fmtDate(new Date(quote.quoteDate))}`, headerTop - 30, 9, font, grey);
      drawRightAt(`${sane(ov.validTillLabel)}: ${fmtDate(tokenExpiry)}`, headerTop - 42, 9, font, grey);
      y = Math.min(y, headerTop - 54);
      hr();
      y -= 20;

    } else {
      // Classic (default): brand bar on top, logo left, centered title
      const headerTop = y;
      drawRightAt(`${sane(ov.quoteNumberLabel)}: ${quote.quoteNumber}`, headerTop - 2, 14, bold, brand);
      drawRightAt(`${sane(ov.dateLabel)}: ${fmtDate(new Date(quote.quoteDate))}`, headerTop - 20, 10, font, grey);
      drawRightAt(`${sane(ov.validTillLabel)}: ${fmtDate(tokenExpiry)}`, headerTop - 34, 10, font, grey);

      if (logo) {
        const scale = Math.min(200 / logo.width, logoMaxH / logo.height, 1);
        const lw = logo.width * scale, lh = logo.height * scale;
        page.drawImage(logo, { x: M, y: headerTop - lh, width: lw, height: lh });
        y = headerTop - lh - 14;
        if (ov.showCompanyName) { text(orgName, M, 14, bold); y -= 18; }
      } else {
        if (ov.showCompanyName) { text(orgName, M, 20, bold); y -= 22; }
      }
      y = Math.min(y, headerTop - 44);
      textC(sane(ov.documentTitle.toUpperCase()), 18, bold, brand);
      y -= 12;
      hr();
      y -= 16;
    }

    // --- Bill To ---
    const zohoMeta = await this.resolveZohoCustomerMeta(quote);
    const isExisting = quote.customerType === 'existing';
    const billToEmail  = isExisting ? (zohoMeta?.email as string | null) ?? null : quote.lead?.email ?? null;
    const billToGstin  = isExisting ? (zohoMeta?.gstin as string | null) ?? null : quote.lead?.gstin ?? null;
    const addr = (zohoMeta?.billing_address as Record<string, unknown> | null) ?? null;
    const addrLine1    = sane((addr?.address  as string) || '');
    const addrLine2    = sane((addr?.street2  as string) || '');
    const cityStateZip = sane([addr?.city, addr?.state, addr?.zip].filter(Boolean).join(', '));
    const addrCountry  = sane((addr?.country as string || '') !== 'India' ? (addr?.country as string || '') : '');

    text(sane(ov.billToLabel.toUpperCase()), M, 9, bold, brand);
    y -= 15;
    text(quote.lead?.companyName || quote.zohoCustomerName || 'Customer', M, 13, bold);
    y -= 15;

    const billToLines: (string | null | undefined)[] = [
      !isExisting ? quote.lead?.contactName : null,
      ov.showBillToEmail ? billToEmail : null,
    ];
    if (ov.showBillToLocation) {
      if (isExisting) {
        billToLines.push(addrLine1 || null, addrLine2 || null, cityStateZip || null, addrCountry || null);
      } else {
        billToLines.push([quote.lead?.city, quote.lead?.state].filter(Boolean).join(', ') || null);
      }
    }
    if (ov.showBillToGstin) {
      billToLines.push(billToGstin ? `GSTIN: ${sane(billToGstin)}` : null);
    }

    for (const l of billToLines.filter((l) => l && l.trim()) as string[]) {
      text(l, M, 11, font, grey);
      y -= 14;
    }
    y -= 6;

    // --- Items header (brand-colored band) ---
    // Build column positions right-to-left based on visible columns
    const amtR = RIGHT;
    let rateR = amtR;
    if (ov.showRateColumn) rateR = amtR - 90;
    let qtyR = rateR;
    if (ov.showQtyColumn) qtyR = rateR - 80;
    const itemMaxW = qtyR - M - (ov.showQtyColumn || ov.showRateColumn ? 60 : 20);
    ensure(34);
    page.drawRectangle({ x: M - 8, y: y - 8, width: RIGHT - M + 16, height: 26, color: brand });
    text('#', M, 10, bold, onBrand);
    text(sane(ov.itemColumnLabel), M + 22, 10, bold, onBrand);
    if (ov.showQtyColumn)  textR(sane(ov.qtyColumnLabel),    qtyR,  10, bold, onBrand);
    if (ov.showRateColumn) textR(sane(ov.rateColumnLabel),   rateR, 10, bold, onBrand);
    textR(sane(ov.amountColumnLabel), amtR, 10, bold, onBrand);
    // Vertical separators within the header band
    if (ov.showTableVerticalLines) {
      const bandBottom = y - 8, bandTop = y - 8 + 26;
      const hdrSeps: number[] = [M + 20];
      if (ov.showQtyColumn)  hdrSeps.push(qtyR - 60);
      if (ov.showRateColumn) hdrSeps.push(rateR - 72);
      hdrSeps.push(amtR - 78);
      for (const vx of hdrSeps) {
        page.drawLine({ start: { x: vx, y: bandBottom }, end: { x: vx, y: bandTop }, thickness: 0.5, color: onBrand, opacity: 0.5 });
      }
    }
    y -= 26;

    // Column separator X positions for rows
    const rowVSeps: number[] = [];
    if (ov.showTableVerticalLines) {
      rowVSeps.push(M + 20);
      if (ov.showQtyColumn)  rowVSeps.push(qtyR - 60);
      if (ov.showRateColumn) rowVSeps.push(rateR - 72);
      rowVSeps.push(amtR - 78);
    }

    // --- Item rows ---
    quote.items.forEach((item, i) => {
      const nameLines = wrap(item.itemName, bold, 12, itemMaxW);
      const extra: string[] = [];
      const domainList = (item.domainList as Array<{ domain: string; qty?: number }> | null) ?? null;
      if (ov.showBillingMeta) {
        if (domainList && domainList.length > 1) {
          extra.push(`Domains (${domainList.length}): ${domainList.slice(0, 4).map((d) => d.domain).join(', ')}${domainList.length > 4 ? ` +${domainList.length - 4} more` : ''}`);
        } else if (item.primaryDomain) {
          extra.push(`Domain Name: ${item.primaryDomain}`);
        }
        if (item.isSubscription && (item.billingCycle || (item.serviceStartDate && item.serviceEndDate))) {
          extra.push(`Subscription Validity: ${formatValidityLabel(item.billingCycle, item.serviceStartDate, item.serviceEndDate, fmtDate)}`);
        }
      }
      if (ov.showItemDescription && item.itemDescription) extra.push(...wrap(item.itemDescription, font, 10, itemMaxW));

      const blockH = nameLines.length * 15 + extra.length * 12 + 10;
      ensure(blockH);
      // Zebra stripe on alternate rows (subtle)
      if (i % 2 === 1) {
        page.drawRectangle({ x: M - 8, y: y + 12 - blockH, width: RIGHT - M + 16, height: blockH, color: tint });
      }
      const rowTop = y;
      // number + amounts aligned to the first line
      text(String(i + 1), M, 11, font, grey);
      if (ov.showQtyColumn)  textR(String(Number(item.quantity)), qtyR,  11);
      if (ov.showRateColumn) textR(money(item.unitPrice),         rateR, 11);
      textR(money(item.lineTotal), amtR, 11, bold);
      // item name (wrapped)
      nameLines.forEach((l) => { text(l, M + 22, 12, bold); y -= 15; });
      // extra lines
      extra.forEach((l) => { text(l, M + 22, 10, font, grey); y -= 12; });
      y -= 4;
      const rowBottom = y;
      // Horizontal divider
      if (ov.showTableHorizontalLines) {
        page.drawLine({ start: { x: M, y }, end: { x: RIGHT, y }, thickness: 0.5, color: line });
      }
      // Vertical column separators
      if (rowVSeps.length > 0) {
        for (const vx of rowVSeps) {
          page.drawLine({ start: { x: vx, y: rowBottom }, end: { x: vx, y: rowTop + 12 }, thickness: 0.5, color: line });
        }
      }
      y -= 10;
      void rowBottom;
    });

    // --- Totals (tinted card, Total value in brand color) ---
    const totRows: Array<{ label: string; value: string; big?: boolean }> = [
      ...(ov.showSubtotalRow ? [{ label: ov.subtotalLabel, value: money(quote.subtotal) }] : []),
      ...(ov.showDiscountRow && Number(quote.discountAmount) > 0 ? [{ label: ov.discountLabel, value: `-${money(quote.discountAmount)}` }] : []),
      ...(ov.showGstRow ? [{ label: ov.taxLabel, value: money(quote.taxAmount) }] : []),
      { label: ov.totalLabel, value: money(quote.totalAmount), big: true },
    ];
    const panelX = 340;
    const panelH = totRows.reduce((h, r) => h + (r.big ? 24 : 16), 0) + 18;
    ensure(panelH + 10);
    const panelTop = y + 4;
    page.drawRectangle({ x: panelX, y: panelTop - panelH, width: RIGHT - panelX + 8, height: panelH, color: tint });
    y = panelTop - 20;
    for (const r of totRows) {
      if (r.big) {
        page.drawLine({ start: { x: panelX + 12, y: y + 10 }, end: { x: RIGHT - 4, y: y + 10 }, thickness: 1, color: line });
      }
      text(r.label, panelX + 12, r.big ? 13 : 11, r.big ? bold : font, r.big ? dark : grey);
      textR(r.value, RIGHT - 4, r.big ? 13 : 11, r.big ? bold : font, r.big ? brand : grey);
      y -= r.big ? 24 : 16;
    }
    y -= 10;

    // --- Pay To (left) · Signature (right) — placed right below totals ---
    const sig = ov.showSignatureSection ? await embedImage(branding?.signatureImageUrl) : null;
    const bankLines = ov.showPayToSection ? [
      branding?.bankAccountHolder,
      branding?.bankName,
      branding?.bankAccountNumber ? `A/C: ${branding.bankAccountNumber}` : '',
      branding?.bankIfsc ? `IFSC: ${branding.bankIfsc}` : '',
    ].filter(Boolean) as string[] : [];
    if (bankLines.length || sig) {
      ensure(80);
      y -= 10;
      const blockTop = y;
      let leftY = blockTop;
      if (bankLines.length) {
        page.drawText(sane(ov.payToLabel.toUpperCase()), { x: M, y: leftY, size: 9, font: bold, color: brand });
        leftY -= 14;
        bankLines.forEach((l, i) => {
          page.drawText(sane(l), { x: M, y: leftY, size: 10, font: i === 0 ? bold : font, color: i === 0 ? dark : grey });
          leftY -= 13;
        });
      }
      let rightY = blockTop;
      if (sig) {
        const scale = Math.min(150 / sig.width, sigMaxH / sig.height, 1);
        const sw = sig.width * scale, sh = sig.height * scale;
        page.drawImage(sig, { x: RIGHT - sw, y: rightY - sh + 8, width: sw, height: sh });
        rightY -= sh + 6;
      }
      const asLbl = sane(ov.signatureLabel);
      page.drawText(asLbl, { x: RIGHT - font.widthOfTextAtSize(asLbl, 9), y: rightY, size: 9, font, color: grey });
      rightY -= 12;
      const orgStr = sane(orgName);
      page.drawText(orgStr, { x: RIGHT - bold.widthOfTextAtSize(orgStr, 10), y: rightY, size: 10, font: bold, color: dark });
      rightY -= 12;
      y = Math.min(leftY, rightY) - 6;
    }

    // --- Notes / Terms (after pay-to/sig, shifted up naturally) ---
    const block = (title: string, body: string) => {
      const lines = body.split(/\r?\n/).flatMap((ln) => wrap(ln, font, 10, RIGHT - M));
      ensure(20 + lines.length * 12);
      text(title, M, 9, bold, grey);
      y -= 14;
      lines.forEach((l) => { text(l, M, 10, font, grey); y -= 12; });
      y -= 8;
    };
    if (ov.showNotesSection && quote.notesToCustomer) block(sane(ov.notesLabel.toUpperCase()), quote.notesToCustomer);
    if (ov.showTermsSection && quote.termsAndConditions) block(sane(ov.termsLabel.toUpperCase()), quote.termsAndConditions);

    // --- Footer: fixed absolute position at the bottom of EVERY page ---
    // Drawn after all content so it appears on page 1 even when content overflows to page 2.
    const allPages = doc.getPages();
    const totalPages = allPages.length;
    for (let pi = 0; pi < totalPages; pi++) {
      const p = allPages[pi];
      if (footerLines.length > 1) {
        const dividerY = M + footerH - 2;
        p.drawLine({ start: { x: M, y: dividerY }, end: { x: RIGHT, y: dividerY }, thickness: 0.5, color: line });
        let fy = dividerY - 11;
        footerLines.forEach((fl, i) => {
          const fnt = i === 0 ? bold : font;
          const sz = i === 0 ? 10 : 9;
          const lw = fnt.widthOfTextAtSize(sane(fl), sz);
          p.drawText(sane(fl), { x: (A4.w - lw) / 2, y: fy, size: sz, font: fnt, color: grey });
          fy -= 10;
        });
      }
      if (totalPages > 1) {
        const pgStr = `Page ${pi + 1} of ${totalPages}`;
        const pgW = font.widthOfTextAtSize(pgStr, 8);
        p.drawText(pgStr, { x: (A4.w - pgW) / 2, y: M - 18, size: 8, font, color: grey });
      }
    }

    const bytes = await doc.save();
    return Buffer.from(bytes);
  }

  // ------------------------------------------------------------------
  // Accept (public, token-based — Mode B only)
  // ------------------------------------------------------------------
  async accept(dto: AcceptQuoteDto) {
    const quote = await this.findByToken(dto.token);

    if (!['Sent', 'Viewed'].includes(quote.status)) {
      throw new BadRequestException(`Quote cannot be accepted in status: ${quote.status}`);
    }
    if (quote.expiryDate < new Date()) {
      throw new BadRequestException('Quote has expired');
    }

    const updated = await this.prisma.quickQuote.update({
      where: { id: quote.id },
      data: { status: 'Accepted', acceptedAt: new Date() },
    });

    // Update lead status to Won — but never downgrade an already-Converted lead
    // (a converted lead accepting a follow-up quote stays Converted; BUG-019).
    if (quote.leadId) {
      await this.prisma.lead.updateMany({
        where: { id: quote.leadId, status: { not: 'Converted' } },
        data: { status: 'Won' },
      });
    }

    this.logger.log(`Quote ${quote.quoteNumber} accepted`);
    return updated;
  }

  // ------------------------------------------------------------------
  // Reject (public, token-based) — customer declines from email / public page
  // ------------------------------------------------------------------
  async reject(dto: RejectQuoteDto) {
    const quote = await this.findByToken(dto.token);

    if (!['Sent', 'Viewed'].includes(quote.status)) {
      throw new BadRequestException(`Quote cannot be declined in status: ${quote.status}`);
    }

    const updated = await this.prisma.quickQuote.update({
      where: { id: quote.id },
      data: {
        status: 'Rejected',
        rejectedAt: new Date(),
        rejectionReason: dto.reason?.trim() || null,
      },
    });

    // Mark the lead Lost so the pipeline reflects the declined deal
    if (quote.leadId) {
      await this.prisma.lead.update({ where: { id: quote.leadId }, data: { status: 'Lost' } });
    }

    this.logger.log(`Quote ${quote.quoteNumber} declined${dto.reason ? ` — "${dto.reason}"` : ''}`);
    return updated;
  }

  /**
   * Admin-side accept (deal confirmed offline) — by quote id, no public token.
   * Allowed from Draft/Sent/Viewed/Expired; sets Accepted + marks the lead Won so the
   * quote can be converted to a Zoho customer + invoice.
   */
  async acceptByAdmin(id: string, user: AuthUser) {
    const quote = await this.findOne(id);
    if (!['Draft', 'Sent', 'Viewed', 'Expired'].includes(quote.status)) {
      throw new BadRequestException(`Quote cannot be accepted in status: ${quote.status}`);
    }

    const updated = await this.prisma.quickQuote.update({
      where: { id },
      data: { status: 'Accepted', acceptedAt: new Date() },
    });

    // Never downgrade an already-Converted lead to Won (BUG-019)
    if (quote.leadId) {
      await this.prisma.lead.updateMany({
        where: { id: quote.leadId, status: { not: 'Converted' } },
        data: { status: 'Won' },
      });
    }

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: id,
      action: 'update',
      changeSummary: `Quote ${quote.quoteNumber} accepted by admin`,
      newValue: updated,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    this.logger.log(`Quote ${quote.quoteNumber} accepted by admin`);
    return updated;
  }

  /**
   * Undo an accidental accept (admin-side). Allowed only while the status is
   * still 'Accepted' — a converted quote is 'Pushed_To_Zoho' and can't be
   * reverted app-side (the Zoho invoice would have to be voided in Zoho).
   * Reverts the quote to 'Sent' (if it was ever sent) or 'Draft', clears
   * acceptedAt, and rolls a 'Won' lead back to 'Quoted'.
   */
  async unacceptByAdmin(id: string, user: AuthUser) {
    const quote = await this.findOne(id);
    if (quote.status !== 'Accepted') {
      throw new BadRequestException(`Quote is not Accepted (status: ${quote.status}) — undo possible nahi`);
    }

    const updated = await this.prisma.quickQuote.update({
      where: { id },
      data: {
        status: quote.sentAt ? 'Sent' : 'Draft',
        acceptedAt: null,
      },
    });

    // Roll the lead back only if the accept moved it to Won (leave Converted etc. alone)
    if (quote.leadId) {
      await this.prisma.lead.updateMany({
        where: { id: quote.leadId, status: 'Won' },
        data: { status: 'Quoted' },
      });
    }

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: id,
      action: 'update',
      changeSummary: `Undid accept status for quote ${quote.quoteNumber} (moved to ${updated.status})`,
      newValue: updated,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    this.logger.log(`Quote ${quote.quoteNumber} accept undone → ${updated.status}`);
    return updated;
  }

  // ------------------------------------------------------------------
  // Delete (Draft only)
  // ------------------------------------------------------------------
  async remove(id: string, user: AuthUser) {
    const quote = await this.findOne(id);
    await this.prisma.quickQuote.delete({ where: { id } });

    await this.auditLogs.logAction({
      entityType: 'quote',
      entityId: id,
      action: 'delete',
      changeSummary: `Quote ${quote.quoteNumber} deleted`,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    return { deleted: true };
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------
  private validateCustomerFields(dto: CreateQuickQuoteDto) {
    if (dto.customer_type === 'lead' && !dto.lead_id) {
      throw new BadRequestException('lead_id is required for lead quotes');
    }
    if (dto.customer_type === 'existing' && !dto.zoho_customer_id) {
      throw new BadRequestException('zoho_customer_id is required for existing customer quotes');
    }
  }

  private computeTotals(dto: CreateQuickQuoteDto | UpdateQuickQuoteDto) {
    const items = (dto.items ?? []).map((item) => {
      const qty = Number(item.quantity);
      const price = Number(item.unit_price);
      const discPct = Number(item.discount_percent ?? 0);
      const taxRate = Number(item.tax_rate ?? 18);

      const lineSubtotal = qty * price;
      const discountAmount = lineSubtotal * (discPct / 100);
      const taxableAmount = lineSubtotal - discountAmount;
      const lineTax = taxableAmount * (taxRate / 100);
      const lineTotal = taxableAmount + lineTax;

      return {
        lineOrder: item.line_order,
        zohoItemId: item.zoho_item_id,
        itemName: item.item_name,
        itemDescription: item.item_description,
        hsnOrSac: item.hsn_or_sac,
        quantity: qty,
        unitPrice: price,
        costPrice: item.cost_price != null ? Number(item.cost_price) : null,
        discountPercent: discPct,
        discountAmount,
        taxRate,
        lineSubtotal,
        lineTax,
        lineTotal,
        isSubscription: item.is_subscription ?? false,
        billingCycle: item.billing_cycle as BillingCycle | undefined,
        serviceStartDate: item.service_period_start ? new Date(item.service_period_start) : null,
        serviceEndDate: item.service_period_end ? new Date(item.service_period_end) : null,
        // Bulk-domains line: first domain doubles as primaryDomain (prefills the Convert modal)
        primaryDomain: item.primary_domain ?? item.domain_list?.[0]?.domain,
        domainList: item.domain_list?.length
          ? item.domain_list.map((d) => ({ domain: d.domain.trim(), qty: d.qty ?? 1 }))
          : undefined,
        renewedSubscriptionId: item.renewed_subscription_id || null,
      };
    });

    const subtotal = items.reduce((s, i) => s + i.lineSubtotal, 0);
    const discountAmount = items.reduce((s, i) => s + i.discountAmount, 0);
    const taxAmount = items.reduce((s, i) => s + i.lineTax, 0);
    const totalAmount = items.reduce((s, i) => s + i.lineTotal, 0);

    return { items, subtotal, discountAmount, taxAmount, totalAmount };
  }
}
