import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { matchItemLine } from './item-line';
import { applyProRataOnce } from './pro-rata';
import { groupByCustomerAndDomain } from './expiry-order';
import { pickLastDocs } from './last-docs';
import { BillingCycle, BusinessType, Prisma, RenewalStatus, SubscriptionLifecycleStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ZohoService } from '../zoho/zoho.service';
import { AnnexureService } from './annexure.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { SettingsService } from '../settings/settings.service';
import type { AuthUser } from '../auth/decorators/current-user.decorator';
import * as Papa from 'papaparse';
import type {
  CreateSubscriptionDto, UpdateSubscriptionDto,
  RenewalQuoteDto, ProrataQuoteDto, StartSubscriptionDto,
  ImportSubscriptionDto, ImportInvoiceRefDto, BulkUpdatePriceDto, BulkUpdateCategoryDto, BulkRenewalQuoteDto,
  CombinedRenewalQuoteDto, InlineImportZohoDocDto,
} from './dto/subscriptions.dto';

const CYCLE_LABEL: Record<string, string> = {
  monthly:     'Monthly',
  quarterly:   'Quarterly',
  half_yearly: 'Half Yearly',
  annual:      '1 Year',
  biennial:    '2 Years',
  triennial:   '3 Years',
  one_time:    'One Time',
};

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly zoho: ZohoService,
    private readonly annexure: AnnexureService,
    private readonly auditLogs: AuditLogsService,
    private readonly settings: SettingsService,
  ) {}

  // ------------------------------------------------------------------
  // List
  // ------------------------------------------------------------------
  async list(params: {
    orgId?: string;
    status?: string;
    billingCycle?: string;
    expiringDays?: number;
    expiringOn?: string;
    search?: string;
    ids?: string[];
    domainId?: string;
    renewalStatus?: string;
    category?: string;
    reconStatus?: string;
    sortBy?: string;
    sortDir?: string;
    page?: number;
    limit?: number;
  }) {
    const { orgId, status, billingCycle, expiringDays, expiringOn, search, ids, domainId, renewalStatus, category, reconStatus, sortBy, sortDir, page = 1, limit = 20 } = params;
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};
    if (orgId)        where.organizationId = orgId;
    if (billingCycle) where.billingCycle = billingCycle;
    if (domainId)     where.domainId = domainId;
    if (category)     where.subscriptionCategory = category;
    Object.assign(where, this.buildLifecycleWhere(status, expiringDays, expiringOn));
    if (search) {
      where.OR = [
        { subscriptionNumber: { contains: search, mode: 'insensitive' } },
        { zohoCustomerName:   { contains: search, mode: 'insensitive' } },
        { zohoItemName:       { contains: search, mode: 'insensitive' } },
        { domain: { domainName: { contains: search, mode: 'insensitive' } } },
        { renewalHistory: { some: { quoteNumber: { contains: search, mode: 'insensitive' } } } },
        { renewalHistory: { some: { invoiceNumber: { contains: search, mode: 'insensitive' } } } },
      ];
    }
    if (ids?.length) where.id = { in: ids };

    if (renewalStatus === 'needs_quote') {
      where.lifecycleStatus = { in: ['Expired', 'Expiring_Soon'] };
      where.processStatus   = 'None';
    } else if (renewalStatus === 'quoted') {
      where.processStatus   = { in: ['Renewal_Quoted', 'Renewal_Invoiced'] };
    } else if (renewalStatus === 'paid') {
      where.processStatus   = 'Renewal_Paid';
    }

    if (reconStatus === 'matched') {
      where.googleResellerMatches = { some: {} };
    } else if (reconStatus === 'unmatched') {
      where.subscriptionCategory  = 'google_workspace';
      where.googleResellerMatches = { none: {} };
    }

    const dir = sortDir === 'desc' ? 'desc' : 'asc';
    const orderBy: Prisma.SubscriptionOrderByWithRelationInput = (() => {
      switch (sortBy) {
        case 'domain':       return { domain: { domainName: dir } };
        case 'item':         return { zohoItemName: dir };
        case 'status':       return { lifecycleStatus: dir };
        case 'last_quote':   return { lastQuoteDate: dir };
        case 'last_invoice': return { lastInvoiceDate: dir };
        default:             return { endDate: 'asc' };
      }
    })();

    // Expiry views (unless a column sort is chosen): one customer's and one domain's
    // subscriptions stay together, so the page is cut after grouping the whole result.
    let pageIds: string[] | null = null;
    const isExpiryView = !!expiringDays || !!expiringOn || status === 'Expired' || status === 'Expiring_Soon';
    if (isExpiryView && !sortBy) {
      const keys = await this.prisma.subscription.findMany({
        where,
        orderBy: { endDate: status === 'Expired' ? 'desc' : 'asc' },
        select: { id: true, zohoCustomerName: true, domain: { select: { domainName: true } } },
      });
      pageIds = groupByCustomerAndDomain(keys, (k) => k.zohoCustomerName, (k) => k.domain?.domainName)
        .slice(skip, skip + limit)
        .map((k) => k.id);
    }

    const [rows, total] = await Promise.all([
      this.prisma.subscription.findMany({
        where: pageIds ? { id: { in: pageIds } } : where,
        orderBy,
        skip: pageIds ? 0 : skip,
        take: limit,
        include: {
          organization: { select: { id: true, name: true, zohoOrgId: true, dataCenter: true } },
          domain:       { select: { id: true, domainName: true, googleCustomerId: true, googleResellerEmail: true } },
          _count:       { select: { renewalHistory: true, comments: true, googleResellerMatches: true } },
          renewalHistory: {
            orderBy: { createdAt: 'desc' },
            take: 15,
            select: {
              id: true,
              quoteId: true,
              quoteNumber: true,
              quoteDate: true,
              invoiceId: true,
              invoiceNumber: true,
              quantity: true,
              sellingPrice: true,
              subtotalAmount: true,
              currency: true,
              serviceStartDate: true,
              serviceEndDate: true,
              businessType: true,
              renewalStatus: true,
              zohoEstimateStatus: true,
              zohoInvoiceStatus: true,
              domain: { select: { domainName: true } },
            },
          },
        },
      }),
      this.prisma.subscription.count({ where }),
    ]);

    const subscriptions = pageIds
      ? pageIds.map((id) => rows.find((r) => r.id === id)!).filter(Boolean)
      : rows;

    return { subscriptions: await this.withDisplayDocs(subscriptions), total, page, limit };
  }

  /** Overrides lastQuote* / lastInvoice* on list rows — see pickLastDocs for the rules. */
  private async withDisplayDocs<T extends {
    id: string; organizationId: string; zohoCustomerId: string | null; zohoItemName: string | null;
    domainId: string; domain: { domainName: string };
  }>(subs: T[]) {
    const customerIds = [...new Set(subs.map(s => s.zohoCustomerId).filter(Boolean) as string[])];
    if (customerIds.length === 0) return subs;

    const [docs, history, siblings] = await Promise.all([
      this.prisma.zohoCustomerDoc.findMany({
        where: { zohoCustomerId: { in: customerIds } },
        include: { lines: { select: { name: true, domain: true } } },
      }),
      this.prisma.renewalHistory.findMany({
        where: { subscriptionId: { in: subs.map(s => s.id) } },
        select: {
          subscriptionId: true, businessType: true,
          quoteId: true, quoteNumber: true, quoteDate: true,
          invoiceId: true, invoiceNumber: true, invoiceDate: true,
        },
      }),
      this.prisma.subscription.groupBy({
        by: ['zohoCustomerId', 'domainId'],
        where: { zohoCustomerId: { in: customerIds } },
        _count: { _all: true },
      }),
    ]);

    return subs.map(sub => {
      const shared = siblings.some(g =>
        g.zohoCustomerId === sub.zohoCustomerId && g.domainId === sub.domainId && g._count._all > 1);
      const { known, ...last } = pickLastDocs({
        docs: docs.filter(d => d.organizationId === sub.organizationId && d.zohoCustomerId === sub.zohoCustomerId),
        history: history.filter(h => h.subscriptionId === sub.id),
        domainName: sub.domain.domainName,
        itemName: shared ? sub.zohoItemName : null,
      });
      return known ? { ...sub, ...last } : sub;
    });
  }

  // ------------------------------------------------------------------
  // Find one
  // ------------------------------------------------------------------
  async findOne(id: string) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id },
      include: {
        organization: { select: { id: true, name: true, zohoOrgId: true, dataCenter: true } },
        domain:       { select: { id: true, domainName: true } },
        originLead:   { select: { id: true, leadNumber: true, companyName: true } },
        originQuickQuote: { select: { id: true, quoteNumber: true } },
        renewalHistory: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
        comments: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!sub) throw new NotFoundException(`Subscription ${id} not found`);

    // Enrich zohoCustomerName from ZohoCache when not stored on the subscription row
    if (!sub.zohoCustomerName && sub.zohoCustomerId) {
      const cached = await this.prisma.zohoCache.findFirst({
        where: { organizationId: sub.organizationId, entityType: 'customer', zohoId: sub.zohoCustomerId },
        select: { displayName: true },
      });
      if (cached?.displayName) return { ...sub, zohoCustomerName: cached.displayName };
    }

    return sub;
  }

  // ------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------
  async addComment(subscriptionId: string, text: string, userEmail: string) {
    await this.findOne(subscriptionId); // 404 guard
    return this.prisma.subscriptionComment.create({
      data: { subscriptionId, text, createdByEmail: userEmail },
    });
  }

  async deleteComment(commentId: string) {
    await this.prisma.subscriptionComment.delete({ where: { id: commentId } });
    return { deleted: true };
  }

  // ------------------------------------------------------------------
  // Bulk Actions
  // ------------------------------------------------------------------
  async bulkUpdatePrice(dto: BulkUpdatePriceDto, user: AuthUser) {
    const { subscriptionIds, newPrice } = dto;
    if (!subscriptionIds.length) {
      throw new BadRequestException('No subscriptions selected');
    }

    const res = await this.prisma.subscription.updateMany({
      where: { id: { in: subscriptionIds } },
      data: {
        subscriptionPrice: newPrice,
      },
    });

    for (const subId of subscriptionIds) {
      await this.auditLogs.logAction({
        entityType: 'subscription',
        entityId: subId,
        action: 'update',
        changeSummary: `Subscription price bulk updated to ${newPrice}`,
        userId: user.id,
        userEmailSnapshot: user.email,
      });
    }

    this.logger.log(`Bulk updated price for ${res.count} subscriptions to ${newPrice}`);
    return { success: true, count: res.count };
  }

  async bulkUpdateCategory(dto: BulkUpdateCategoryDto, user: AuthUser) {
    const { subscriptionIds, newCategory } = dto;
    if (!subscriptionIds.length) {
      throw new BadRequestException('No subscriptions selected');
    }

    const res = await this.prisma.subscription.updateMany({
      where: { id: { in: subscriptionIds } },
      data: { subscriptionCategory: newCategory ?? null },
    });

    for (const subId of subscriptionIds) {
      await this.auditLogs.logAction({
        entityType: 'subscription',
        entityId: subId,
        action: 'update',
        changeSummary: newCategory
          ? `Subscription category bulk updated to ${newCategory}`
          : 'Subscription category bulk cleared',
        userId: user.id,
        userEmailSnapshot: user.email,
      });
    }

    this.logger.log(`Bulk updated category for ${res.count} subscriptions to ${newCategory ?? 'null'}`);
    return { success: true, count: res.count };
  }

  async bulkUpdateStatus(dto: { subscriptionIds: string[], status: string }, user: AuthUser) {
    const { subscriptionIds, status } = dto;
    const result = await this.prisma.subscription.updateMany({
      where: { id: { in: subscriptionIds } },
      data: { lifecycleStatus: status as SubscriptionLifecycleStatus }
    });

    for (const subId of subscriptionIds) {
      await this.auditLogs.logAction({
        entityType: 'subscription',
        entityId: subId,
        action: 'update',
        changeSummary: `Subscription status bulk updated to ${status}`,
        userId: user.id,
        userEmailSnapshot: user.email,
      });
    }

    return { updatedCount: result.count };
  }

  async bulkRenewalQuote(dto: BulkRenewalQuoteDto) {
    const { subscriptionIds, priceOverrides } = dto;
    if (!subscriptionIds.length) throw new BadRequestException('No subscriptions selected');

    // 1. Fetch all selected subscriptions with needed relations
    const subs = await this.prisma.subscription.findMany({
      where: { id: { in: subscriptionIds } },
      include: {
        organization: true,
        domain: true,
      },
    });

    if (!subs.length) throw new NotFoundException('Subscriptions not found');

    // 2. Group subscriptions PER CUSTOMER (not per item): a customer whose subs
    //    share cycle + end-month gets ONE quote even across different items —
    //    mixed-item groups are built as a multi-line estimate via the combined-
    //    quote engine below (user decision 2026-07-16; was one quote per item).
    // Key: orgId_zohoCustomerId_billingCycle_endMonthYear
    const groups = new Map<string, typeof subs>();

    for (const sub of subs) {
      if (!['Active', 'Expiring_Soon', 'Expired'].includes(sub.lifecycleStatus)) {
        this.logger.warn(`Skipping sub ${sub.id} (Status: ${sub.lifecycleStatus})`);
        continue;
      }

      const endDate = new Date(sub.endDate);
      const monthYear = `${endDate.getFullYear()}-${String(endDate.getMonth() + 1).padStart(2, '0')}`;
      const key = `${sub.organizationId}_${sub.zohoCustomerId}_${sub.billingCycle}_${monthYear}`;

      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(sub);
    }

    const results = [];
    let totalAmountSummary = 0;

    // Legacy per-item override key (kept so any caller still sending the old
    // orgId_cust_item_cycle_month keys keeps working).
    const legacyKeyOf = (s: (typeof subs)[number]) => {
      const e = new Date(s.endDate);
      const my = `${e.getFullYear()}-${String(e.getMonth() + 1).padStart(2, '0')}`;
      return `${s.organizationId}_${s.zohoCustomerId}_${s.zohoItemId}_${s.billingCycle}_${my}`;
    };

    // 3. Process each group
    for (const [key, groupSubs] of groups.entries()) {
      try {
        const firstSub = groupSubs[0];

        // Mixed items (or mixed rates) in one customer-group → one multi-line
        // estimate via the combined-quote engine (lines merged by item+dates+rate,
        // per-line ≥100-domain annexure handled there).
        const uniform = new Set(groupSubs.map((s) =>
          `${s.zohoItemId}|${Number(s.nextRenewalPrice ?? s.subscriptionPrice)}`,
        )).size === 1;
        if (!uniform) {
          const combinedOverrides: Record<string, number> = {};
          for (const s of groupSubs) {
            const o = priceOverrides?.[legacyKeyOf(s)] ?? priceOverrides?.[key];
            if (o !== undefined) combinedOverrides[s.id] = Number(o);
          }
          const combined = await this.combinedRenewalQuote({
            subscriptionIds: groupSubs.map((s) => s.id),
            ...(Object.keys(combinedOverrides).length ? { priceOverrides: combinedOverrides } : {}),
          });
          totalAmountSummary += combined.totalAmount;
          results.push({
            groupKey: key,
            zohoCustomerName: firstSub.zohoCustomerName,
            zohoItemName: `Combined (${combined.lineCount} lines · ${combined.domainCount} domains)`,
            domainCount: combined.domainCount,
            totalAmount: combined.totalAmount,
            zohoEstimateNumber: combined.zohoEstimateNumber,
            hasAnnexure: false,
            renewalBatchId: combined.renewalBatchId,
            subscriptionIds: combined.subscriptionIds,
          });
          this.logger.log(
            `Created combined bulk quote ${combined.zohoEstimateNumber} (${combined.lineCount} lines / ${combined.domainCount} domains)`,
          );
          continue;
        }
        const domainCount = groupSubs.length;
        
        // Determine unit price
        // Prioritize: Override > nextRenewalPrice > subscriptionPrice
        const groupOverride = priceOverrides?.[key] ?? priceOverrides?.[legacyKeyOf(firstSub)];
        const unitPrice = groupOverride !== undefined 
          ? Number(groupOverride)
          : Number(firstSub.nextRenewalPrice ?? firstSub.subscriptionPrice);

        const totalAmount = unitPrice * domainCount;
        totalAmountSummary += totalAmount;

        // Determine new dates based on firstSub's cycle
        const newStartDate = new Date(firstSub.endDate);
        newStartDate.setDate(newStartDate.getDate() + 1);
        const adjustedEndDate = this.addBillingCycle(newStartDate, firstSub.billingCycle as BillingCycle);

        const isBulk = domainCount >= 100;

        // "first-domain +N more" summary for the Domain Name fields (per user: single
        // aggregated line, so we can't list every domain in the per-line field).
        const firstDomain = firstSub.domain.domainName;
        const domainSummary = domainCount > 1 ? `${firstDomain} +${domainCount - 1} more` : firstDomain;

        const cycleLabel = CYCLE_LABEL[firstSub.billingCycle] ?? firstSub.billingCycle;
        const periodValue = `${cycleLabel} (${this.formatDateDMY(newStartDate)} to ${this.formatDateDMY(adjustedEndDate)})`;
        const periodLine = `Subscription Period: ${periodValue}`;
        // bulkRenewalQuote always creates 1 line item per estimate → always prepend Zoho item description
        const zohoItemDesc = await this.getZohoItemDesc(firstSub.organizationId, firstSub.zohoItemId);
        let description: string;
        if (zohoItemDesc) {
          const { desc: filled, domainFilled, periodFilled } = this.fillZohoDescPlaceholders(
            zohoItemDesc,
            domainSummary,
            periodValue,
          );
          description = filled;
          if (domainCount === 1) {
            if (!domainFilled) description += `\nDomain Name: ${groupSubs[0].domain.domainName}`;
          } else if (isBulk) {
            description += `\nBulk order for ${domainCount} domains — see attached Technical Annexure.`;
          } else {
            description += `\nTotal of domain: [${domainCount}]\n${groupSubs.map(s => s.domain.domainName).join(', ')}`;
          }
          if (!periodFilled) description += `\n${periodLine}`;
        } else {
          if (domainCount === 1) {
            description = `Domain Name: ${groupSubs[0].domain.domainName}\n${periodLine}`;
          } else if (isBulk) {
            description = `Bulk order for ${domainCount} domains — see attached Technical Annexure.\n${periodLine}`;
          } else {
            description = `Total of domain: [${domainCount}]\n${groupSubs.map(s => s.domain.domainName).join(', ')}\n${periodLine}`;
          }
        }

        // Header + line-item custom fields, both via the org-aware mapping helper
        // (never hardcode Zoho labels/api_names — they vary per org; e.g. this org's
        // field is labelled "Business Type?" not "Business Type", which 400'd the create).
        const businessTypeLabel = await this.zoho.getBusinessTypeLabel(firstSub.organizationId, 'Renewal');
        const { options: billingOpts } = await this.zoho.getBillingOptions(firstSub.organizationId);
        const subsPeriodLabel =
          billingOpts.find(o => o.value === firstSub.billingCycle)?.label ?? '';
        const startIso = this.formatDate(newStartDate);
        const endIso = this.formatDate(adjustedEndDate);
        const costStr = firstSub.costPrice != null ? String(Number(firstSub.costPrice)) : '';

        const bulkTodayMidnight = new Date(); bulkTodayMidnight.setHours(0, 0, 0, 0);
        const bulkFallbackExpiry = new Date(bulkTodayMidnight);
        bulkFallbackExpiry.setDate(bulkTodayMidnight.getDate() + 3);
        const bulkQuoteExpiry = newStartDate >= bulkTodayMidnight
          ? this.formatDate(newStartDate)
          : this.formatDate(bulkFallbackExpiry);

        const estimateCf = await this.zoho.buildCustomFields(firstSub.organizationId, 'estimates', {
          business_type:  businessTypeLabel,   // → cf_new_business
          billing_period: subsPeriodLabel,     // → cf_billing_period
          domain_name:    domainSummary,       // → cf_domain_name (header)
          service_expiry: endIso,              // → cf_next_invoice_date
          quantity:       String(domainCount), // → cf_total_licences
        });
        const lineItemCf = await this.zoho.buildCustomFields(firstSub.organizationId, 'items', {
          domain_name: domainSummary,          // → cf_domain_name (line item)
          start_date:  startIso,               // → cf_subscription_start_date
          end_date:    endIso,                 // → cf_subscription_end_date
          cost_price:  costStr,                // → cf_cost_price
        });

        // Build Zoho Estimate Payload
        const estimatePayload = {
          customer_id:      firstSub.zohoCustomerId,
          date:             this.formatDate(new Date()),
          expiry_date:      bulkQuoteExpiry,
          reference_number: `${domainSummary} (Renewal)`,
          line_items: [
            {
              item_id: firstSub.zohoItemId,
              name: firstSub.zohoItemName || 'Subscription Renewal',
              description,
              rate: unitPrice,
              quantity: domainCount,
              ...(lineItemCf.length ? { item_custom_fields: lineItemCf } : {}),
            }
          ],
          ...(estimateCf.length ? { custom_fields: estimateCf } : {}),
        };

        // Create Estimate in Zoho
        const client = await this.zoho.clientFor(firstSub.organizationId);
        let estimateRes: { code: number; message: string; estimate: any };
        try {
          estimateRes = await client.post<{ code: number; message: string; estimate: any }>('/estimates', estimatePayload);
        } catch (err: any) {
          const zohoMsg = err?.response?.data?.message ?? err?.response?.data ?? err.message;
          this.logger.error(`Zoho /estimates 400: ${JSON.stringify(zohoMsg)} | payload: ${JSON.stringify(estimatePayload)}`);
          throw new Error(`Zoho Error: ${typeof zohoMsg === 'string' ? zohoMsg : JSON.stringify(zohoMsg)}`);
        }

        if (estimateRes.code !== 0) {
          throw new Error(`Zoho Error: ${estimateRes.message}`);
        }

        const estimate = estimateRes.estimate;

        const annexureData = isBulk ? groupSubs.map(s => ({
          domainName: s.domain.domainName,
          status: s.lifecycleStatus
        })) : null;

        if (isBulk) {
          // Fire and forget, or await it if we want to ensure it's attached before finishing
          await this.annexure.generateAndUploadAnnexure(
            firstSub.organizationId,
            estimate.estimate_id,
            estimate.estimate_number,
            annexureData! as { domainName: string; status: string }[]
          );
        }

        // Save RenewalHistories & Update Subscriptions

        const batch = await this.prisma.renewalBatch.create({
          data: {
            organizationId: firstSub.organizationId,
            zohoCustomerId: firstSub.zohoCustomerId,
            zohoCustomerName: firstSub.zohoCustomerName,
            zohoItemId: firstSub.zohoItemId,
            zohoItemName: firstSub.zohoItemName,
            billingCycle: firstSub.billingCycle,
            domainCount,
            unitPrice,
            totalAmount,
            zohoEstimateId: estimate.estimate_id,
            zohoEstimateNumber: estimate.estimate_number,
            hasAnnexure: isBulk,
            annexureData: annexureData ?? undefined,
          }
        });

        // Save RenewalHistories & Update Subscriptions
        const subIds = groupSubs.map(s => s.id);
        
        await this.prisma.$transaction(async (tx) => {
          for (const s of groupSubs) {
            await tx.renewalHistory.create({
              data: {
                subscriptionId: s.id,
                organizationId: s.organizationId,
                domainId: s.domainId,
                businessType: 'Renewal',
                billingCycle: s.billingCycle as BillingCycle,
                quantity: 1, // per sub, it's 1 domain
                sellingPrice: unitPrice,
                subtotalAmount: unitPrice,
                renewalStatus: 'Quoted',
                zohoEstimateStatus: 'draft',
                quoteId: estimate.estimate_id,
                quoteNumber: estimate.estimate_number,
                quoteDate: new Date(),
                rawQuotePayload: estimate,
                bulkRenewalBatchId: batch.id,
              }
            });
          }

          await tx.subscription.updateMany({
            where: { id: { in: subIds } },
            data: { processStatus: 'Renewal_Quoted' }
          });
        });

        results.push({
          groupKey: key,
          zohoCustomerName: firstSub.zohoCustomerName,
          zohoItemName: firstSub.zohoItemName,
          domainCount,
          totalAmount,
          zohoEstimateNumber: estimate.estimate_number,
          hasAnnexure: isBulk,
          renewalBatchId: batch.id,
          subscriptionIds: subIds,
        });

        this.logger.log(`Created bulk quote ${estimate.estimate_number} for ${domainCount} domains`);

      } catch (err: any) {
        const zohoDetail = err?.response?.data?.message ?? err?.response?.data ?? null;
        const errorMsg = zohoDetail ? `${err.message} — Zoho: ${JSON.stringify(zohoDetail)}` : err.message;
        this.logger.error(`Failed to process group ${key}: ${errorMsg}`);
        results.push({ groupKey: key, error: errorMsg });
      }
    }

    const failed = results.filter((r): r is { groupKey: string; error: string } => 'error' in r);
    const succeeded = results.filter((r) => !('error' in r));
    return {
      batches: results,
      totalGroups: groups.size,
      totalAmount: totalAmountSummary,
      createdCount: succeeded.length,
      failedCount: failed.length,
      estimateNumbers: succeeded.map((r) => (r as { zohoEstimateNumber?: string }).zohoEstimateNumber).filter(Boolean),
      // Batch ids of the just-created runs — the UI navigates to the batch review screen with these.
      batchIds: succeeded.map((r) => (r as { renewalBatchId?: string }).renewalBatchId).filter(Boolean),
      errors: failed.map((r) => r.error),
    };
  }

  // ------------------------------------------------------------------
  // Combined single quote — collapse many subscriptions of ONE customer
  // (mixed items / cycles / renewal months) into a single multi-line Zoho
  // estimate. Each subscription becomes its own line item carrying its own
  // renewal period + domain; the estimate HEADER custom fields are taken from
  // the subscription whose renewal date is nearest / most overdue (earliest
  // endDate). One RenewalBatch links every sub's history to the one estimate.
  // ------------------------------------------------------------------
  async combinedRenewalQuote(dto: CombinedRenewalQuoteDto) {
    const { subscriptionIds, priceOverrides } = dto;
    if (!subscriptionIds?.length) throw new BadRequestException('No subscriptions selected');

    const subs = await this.prisma.subscription.findMany({
      where: { id: { in: subscriptionIds } },
      include: { organization: true, domain: true },
    });
    if (!subs.length) throw new NotFoundException('Subscriptions not found');

    // A combined quote is per-customer: every selected sub must share org + customer.
    const orgId = subs[0].organizationId;
    const custId = subs[0].zohoCustomerId;
    if (subs.some((s) => s.organizationId !== orgId || s.zohoCustomerId !== custId)) {
      throw new BadRequestException('Combined quote requires all subscriptions from the same customer & organization');
    }

    // Only renewable subs contribute to the quote.
    const renewable = subs.filter((s) => ['Active', 'Expiring_Soon', 'Expired'].includes(s.lifecycleStatus));
    if (!renewable.length) {
      throw new BadRequestException('No renewable subscriptions (Active / Expiring Soon / Expired) selected');
    }

    // Header comes from the nearest-renewal / most-overdue sub (earliest endDate).
    const headerSub = [...renewable].sort(
      (a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime(),
    )[0];

    // Compute each subscription's renewal term/price. Each domain keeps its own
    // renewal_history row regardless of how estimate lines are grouped below.
    type SubInfo = {
      sub: (typeof renewable)[number];
      unitPrice: number;
      qty: number;
      newStart: Date;
      adjEnd: Date;
      startIso: string;
      endIso: string;
    };
    const subInfos: SubInfo[] = renewable.map((s) => {
      const newStart = new Date(s.endDate);
      newStart.setDate(newStart.getDate() + 1);
      const adjEnd = this.addBillingCycle(newStart, s.billingCycle as BillingCycle);
      const override = priceOverrides?.[s.id];
      const unitPrice = override !== undefined
        ? Number(override)
        : Number(s.nextRenewalPrice ?? s.subscriptionPrice);
      const qty = Number(s.quantity) || 1;
      return {
        sub: s, unitPrice, qty, newStart, adjEnd,
        startIso: this.formatDate(newStart), endIso: this.formatDate(adjEnd),
      };
    });

    const totalAmount = subInfos.reduce((sum, si) => sum + si.unitPrice * si.qty, 0);

    // Merge into estimate lines: ONE line per (item + renewal period + rate). Subs
    // sharing all three collapse into a single line; the domains (with their
    // quantities) are listed in that line's description as "domain.com (qty)".
    const lineGroups = new Map<string, SubInfo[]>();
    for (const si of subInfos) {
      const key = `${si.sub.zohoItemId}::${si.startIso}::${si.endIso}::${si.unitPrice}`;
      const arr = lineGroups.get(key);
      if (arr) arr.push(si);
      else lineGroups.set(key, [si]);
    }

    const BULK_THRESHOLD = 100; // ≥100 domains in one line → summarize + annexure (like "Generate Bulk Quotes")
    const ITEM_DESC_LINE_THRESHOLD = 5; // Zoho item description shown only when quote has ≤5 line items
    const lineItems: any[] = [];
    const bulkAnnexures: { domains: SubInfo[]; label: string; subtitle: string }[] = [];
    let lineIdx = 0;

    // Batch-fetch Zoho item descriptions from cache (skipped entirely when >5 lines to keep quote compact)
    const showItemDesc = lineGroups.size <= ITEM_DESC_LINE_THRESHOLD;
    const itemDescMap = new Map<string, string>();
    if (showItemDesc) {
      const uniqueItemIds = [...new Set([...lineGroups.values()].map((g) => g[0].sub.zohoItemId))];
      const cacheRows = await this.prisma.zohoCache.findMany({
        where: { organizationId: orgId, entityType: 'item', zohoId: { in: uniqueItemIds } },
        select: { zohoId: true, extra: true },
      });
      for (const row of cacheRows) {
        itemDescMap.set(row.zohoId, ((row.extra as Record<string, unknown>)?.description as string) ?? '');
      }
    }

    for (const group of lineGroups.values()) {
      lineIdx++;
      const first = group[0];
      const domainCount = group.length;
      const lineQty = group.reduce((sum, g) => sum + g.qty, 0);
      const isBulk = domainCount >= BULK_THRESHOLD;
      const period = `${this.formatDateDMY(first.newStart)} to ${this.formatDateDMY(first.adjEnd)}`;

      const cycleLabel = CYCLE_LABEL[first.sub.billingCycle] ?? first.sub.billingCycle;
      const periodValue = `${cycleLabel} (${this.formatDateDMY(first.newStart)} to ${this.formatDateDMY(first.adjEnd)})`;
      const periodLine = `Subscription Period: ${periodValue}`;
      const domainForPlaceholder = domainCount === 1
        ? group[0].sub.domain.domainName
        : `${group[0].sub.domain.domainName} +${domainCount - 1} more`;
      const zohoItemDesc = itemDescMap.get(first.sub.zohoItemId) ?? '';
      let description: string;
      if (zohoItemDesc) {
        const { desc: filled, domainFilled, periodFilled } = this.fillZohoDescPlaceholders(
          zohoItemDesc,
          domainForPlaceholder,
          periodValue,
        );
        description = filled;
        if (domainCount === 1) {
          if (!domainFilled) description += `\nDomain Name: ${group[0].sub.domain.domainName}`;
        } else if (isBulk) {
          description += `\nBulk order for ${domainCount} domains — see attached Technical Annexure.`;
          bulkAnnexures.push({ domains: group, label: `L${lineIdx}`, subtitle: `${first.sub.zohoItemName ?? 'Item'} · ${period}` });
        } else {
          const domainLines = group.map((g) => g.qty !== 1 ? `${g.sub.domain.domainName} (${g.qty})` : g.sub.domain.domainName).join(', ');
          description += `\nTotal of domain: [${domainCount}]\n${domainLines}`;
        }
        if (!periodFilled) description += `\n${periodLine}`;
      } else {
        if (domainCount === 1) {
          description = `Domain Name: ${group[0].sub.domain.domainName}\n${periodLine}`;
        } else if (isBulk) {
          description = `Bulk order for ${domainCount} domains — see attached Technical Annexure.\n${periodLine}`;
          bulkAnnexures.push({ domains: group, label: `L${lineIdx}`, subtitle: `${first.sub.zohoItemName ?? 'Item'} · ${period}` });
        } else {
          const domainLines = group.map((g) => g.qty !== 1 ? `${g.sub.domain.domainName} (${g.qty})` : g.sub.domain.domainName).join(', ');
          description = `Total of domain: [${domainCount}]\n${domainLines}\n${periodLine}`;
        }
      }

      const firstDomain = first.sub.domain.domainName;
      const domainSummary = domainCount > 1 ? `${firstDomain} +${domainCount - 1} more` : firstDomain;
      const costStr = first.sub.costPrice != null ? String(Number(first.sub.costPrice)) : '';

      const lineItemCf = await this.zoho.buildCustomFields(orgId, 'items', {
        domain_name: domainSummary,
        start_date:  first.startIso,
        end_date:    first.endIso,
        cost_price:  costStr,
      });

      lineItems.push({
        item_id: first.sub.zohoItemId,
        name: first.sub.zohoItemName || 'Subscription Renewal',
        description,
        rate: first.unitPrice,
        quantity: lineQty,
        ...(lineItemCf.length ? { item_custom_fields: lineItemCf } : {}),
      });
    }

    // Header custom fields — from the nearest-renewal sub (per user's decision).
    const headerStart = new Date(headerSub.endDate);
    headerStart.setDate(headerStart.getDate() + 1);
    const headerAdjEnd = this.addBillingCycle(headerStart, headerSub.billingCycle as BillingCycle);
    const headerEndIso = this.formatDate(headerAdjEnd);

    const combinedTodayMidnight = new Date(); combinedTodayMidnight.setHours(0, 0, 0, 0);
    const combinedFallbackExpiry = new Date(combinedTodayMidnight);
    combinedFallbackExpiry.setDate(combinedTodayMidnight.getDate() + 3);
    const combinedQuoteExpiry = headerStart >= combinedTodayMidnight
      ? this.formatDate(headerStart)
      : this.formatDate(combinedFallbackExpiry);

    const businessTypeLabel = await this.zoho.getBusinessTypeLabel(orgId, 'Renewal');
    const { options: billingOpts } = await this.zoho.getBillingOptions(orgId);
    const headerPeriodLabel =
      billingOpts.find((o) => o.value === headerSub.billingCycle)?.label ?? '';
    const domainSummary = renewable.length > 1
      ? `${headerSub.domain.domainName} +${renewable.length - 1} more`
      : headerSub.domain.domainName;

    const estimateCf = await this.zoho.buildCustomFields(orgId, 'estimates', {
      business_type:  businessTypeLabel,
      billing_period: headerPeriodLabel,
      domain_name:    domainSummary,
      service_expiry: headerEndIso,
      quantity:       String(renewable.length),
    });

    const estimatePayload = {
      customer_id:      custId,
      date:             this.formatDate(new Date()),
      expiry_date:      combinedQuoteExpiry,
      reference_number: `${domainSummary} (Renewal)`,
      line_items: lineItems,
      ...(estimateCf.length ? { custom_fields: estimateCf } : {}),
    };

    const client = await this.zoho.clientFor(orgId);
    let estimateRes: { code: number; message: string; estimate: any };
    try {
      estimateRes = await client.post<{ code: number; message: string; estimate: any }>('/estimates', estimatePayload);
    } catch (err: any) {
      const zohoMsg = err?.response?.data?.message ?? err?.response?.data ?? err.message;
      this.logger.error(`Zoho /estimates 400: ${JSON.stringify(zohoMsg)} | payload: ${JSON.stringify(estimatePayload)}`);
      throw new Error(`Zoho Error: ${typeof zohoMsg === 'string' ? zohoMsg : JSON.stringify(zohoMsg)}`);
    }
    if (estimateRes.code !== 0) {
      throw new Error(`Zoho Error: ${estimateRes.message}`);
    }
    const estimate = estimateRes.estimate;

    // Attach a Technical Annexure per large (≥100-domain) line group.
    for (const a of bulkAnnexures) {
      await this.annexure.generateAndUploadAnnexure(
        orgId,
        estimate.estimate_id,
        estimate.estimate_number,
        a.domains.map((d) => ({
          domainName: d.sub.domain.domainName,
          status:     d.sub.lifecycleStatus,
          quantity:   d.qty,
        })),
        { subtitle: a.subtitle, fileLabel: a.label },
      );
    }

    // Persist one RenewalBatch (scalar summary columns carry header/representative
    // values; the full per-domain breakdown lives in annexureData) + link every sub.
    const batch = await this.prisma.renewalBatch.create({
      data: {
        organizationId:   orgId,
        zohoCustomerId:   custId,
        zohoCustomerName: headerSub.zohoCustomerName,
        zohoItemId:       headerSub.zohoItemId,
        zohoItemName:     `Combined Quote (${lineGroups.size} lines · ${renewable.length} domains)`,
        billingCycle:     headerSub.billingCycle,
        domainCount:      renewable.length,
        unitPrice:        headerSub.subscriptionPrice,
        totalAmount,
        zohoEstimateId:     estimate.estimate_id,
        zohoEstimateNumber: estimate.estimate_number,
        hasAnnexure:      bulkAnnexures.length > 0,
        annexureData: subInfos.map((si) => ({
          domainName: si.sub.domain.domainName,
          itemName:   si.sub.zohoItemName,
          unitPrice:  si.unitPrice,
          quantity:   si.qty,
          startDate:  si.startIso,
          endDate:    si.endIso,
        })),
      },
    });

    const subIds = renewable.map((s) => s.id);
    await this.prisma.$transaction(async (tx) => {
      for (const si of subInfos) {
        await tx.renewalHistory.create({
          data: {
            subscriptionId:  si.sub.id,
            organizationId:  orgId,
            domainId:        si.sub.domainId,
            businessType:    'Renewal',
            billingCycle:    si.sub.billingCycle as BillingCycle,
            quantity:        si.qty,
            sellingPrice:    si.unitPrice,
            subtotalAmount:  si.unitPrice * si.qty,
            serviceStartDate: si.newStart,
            serviceEndDate:   si.adjEnd,
            renewalStatus:   'Quoted',
            zohoEstimateStatus: 'draft',
            quoteId:         estimate.estimate_id,
            quoteNumber:     estimate.estimate_number,
            quoteDate:       new Date(),
            rawQuotePayload: estimate,
            bulkRenewalBatchId: batch.id,
          },
        });
      }
      await tx.subscription.updateMany({
        where: { id: { in: subIds } },
        data: {
          processStatus:   'Renewal_Quoted',
          lastQuoteId:     estimate.estimate_id,
          lastQuoteNumber: estimate.estimate_number,
          lastQuoteDate:   new Date(),
        },
      });
    });

    this.logger.log(
      `Created combined quote ${estimate.estimate_number} for customer ${custId} — ${lineGroups.size} lines / ${renewable.length} domains, total ${totalAmount}`,
    );

    return {
      renewalBatchId: batch.id,
      zohoEstimateId: estimate.estimate_id,
      zohoEstimateNumber: estimate.estimate_number,
      lineCount: lineGroups.size,
      domainCount: renewable.length,
      totalAmount,
      skippedCount: subs.length - renewable.length,
      subscriptionIds: subIds,
    };
  }

  // ------------------------------------------------------------------
  // Bulk Export / Import CSV
  // ------------------------------------------------------------------
  /**
   * Dashboard alerts: the complete lists, with only the fields the panel shows.
   * The paged list endpoint is not used because it loads far more per row.
   */
  async listAlerts() {
    const select = {
      id: true,
      subscriptionNumber: true,
      zohoCustomerId: true,
      zohoCustomerName: true,
      zohoItemName: true,
      endDate: true,
      lifecycleStatus: true,
      domain: { select: { domainName: true } },
      organization: { select: { id: true, name: true } },
    } as const;

    const [expired, expiringIn30] = await Promise.all([
      this.prisma.subscription.findMany({
        where: this.buildLifecycleWhere('Expired'),
        select,
        orderBy: { endDate: 'desc' }, // most recently expired first
      }),
      this.prisma.subscription.findMany({
        where: this.buildLifecycleWhere(undefined, 30),
        select,
        orderBy: { endDate: 'asc' },
      }),
    ]);

    return { expired, expiringIn30 };
  }

  async exportCsv(params: {
    orgId?: string;
    status?: string;
    billingCycle?: string;
    expiringDays?: number;
    search?: string;
  }) {
    // Re-use the list filtering logic
    const { orgId, status, billingCycle, expiringDays, search } = params;
    
    const where: Record<string, unknown> = {};
    if (orgId)        where.organizationId = orgId;
    if (billingCycle) where.billingCycle = billingCycle;
    Object.assign(where, this.buildLifecycleWhere(status, expiringDays));
    if (search) {
      where.OR = [
        { subscriptionNumber: { contains: search, mode: 'insensitive' } },
        { zohoCustomerName:   { contains: search, mode: 'insensitive' } },
        { zohoItemName:       { contains: search, mode: 'insensitive' } },
        { domain: { domainName: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const subscriptions = await this.prisma.subscription.findMany({
      where,
      include: {
        domain: true,
        organization: true,
      },
      orderBy: { endDate: 'asc' },
    });

    // Batch-load human-readable Customer Numbers and Item SKUs from ZohoCache
    const orgIds      = [...new Set(subscriptions.map(s => s.organizationId))];
    const customerIds = [...new Set(subscriptions.map(s => s.zohoCustomerId))];
    const itemIds     = [...new Set(subscriptions.map(s => s.zohoItemId))];

    const [customerCaches, itemCaches] = await Promise.all([
      this.prisma.zohoCache.findMany({
        where: { entityType: 'customer', organizationId: { in: orgIds }, zohoId: { in: customerIds } },
        select: { organizationId: true, zohoId: true, extra: true },
      }),
      this.prisma.zohoCache.findMany({
        where: { entityType: 'item', organizationId: { in: orgIds }, zohoId: { in: itemIds } },
        select: { organizationId: true, zohoId: true, extra: true },
      }),
    ]);

    // key = "orgId:zohoId" → human-readable value
    const customerNumMap = new Map<string, string>(
      customerCaches.map(c => [
        `${c.organizationId}:${c.zohoId}`,
        ((c.extra as Record<string, unknown>)?.contact_number as string) ?? '',
      ]),
    );
    const itemSkuMap = new Map<string, string>(
      itemCaches.map(i => [
        `${i.organizationId}:${i.zohoId}`,
        ((i.extra as Record<string, unknown>)?.sku as string) ?? '',
      ]),
    );

    const csvData = subscriptions.map(sub => ({
      ID: sub.id,
      Subscription_Number: sub.subscriptionNumber,
      Customer_Number: customerNumMap.get(`${sub.organizationId}:${sub.zohoCustomerId}`) || sub.zohoCustomerId,
      Customer_Name: sub.zohoCustomerName,
      Item_SKU: itemSkuMap.get(`${sub.organizationId}:${sub.zohoItemId}`) || sub.zohoItemId,
      Item_Name: sub.zohoItemName,
      Domain_Name: sub.domain?.domainName,
      Start_Date: sub.startDate ? this.formatDate(sub.startDate) : '',
      End_Date: sub.endDate ? this.formatDate(sub.endDate) : '',
      Billing_Cycle: sub.billingCycle,
      Quantity: Number(sub.quantity),
      Price: Number(sub.subscriptionPrice),
      Next_Renewal_Price: sub.nextRenewalPrice ? Number(sub.nextRenewalPrice) : '',
      Cost: Number(sub.costPrice),
      Status: sub.lifecycleStatus,
    }));

    return Papa.unparse(csvData);
  }

  async importCsv(fileBuffer: Buffer, fileName?: string, createdBy?: string) {
    const csvString = fileBuffer.toString('utf-8');
    const parsed = Papa.parse(csvString, {
      header: true,
      skipEmptyLines: true,
    });

    if (parsed.errors.length > 0) {
      throw new BadRequestException(`CSV Parsing Error: ${parsed.errors[0].message}`);
    }

    const rows = parsed.data as any[];
    let updatedCount = 0;

    // Structured records — kept in full in csv_import_logs even when the
    // human-readable string arrays returned to the caller get long.
    const skippedRows: { row: number; id: string | null; reason: string }[] = [];
    const errorRows: { row: number; id: string | null; reason: string }[] = [];

    // Valid statuses from prisma enum
    const validStatuses = [
      'Pending', 'Active', 'Expiring_Soon', 'Expired',
      'Suspended', 'Cancelled'
    ];

    const parseDateString = (dateStr: string): Date | null => {
      if (!dateStr) return null;
      // Handle DD-MM-YYYY or DD/MM/YYYY
      if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(dateStr)) {
        const parts = dateStr.split(/[-/]/);
        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const year = parseInt(parts[2], 10);
        const d = new Date(year, month, day);
        if (!isNaN(d.getTime())) return d;
      }
      const d2 = new Date(dateStr);
      return isNaN(d2.getTime()) ? null : d2;
    };

    const shortId = (id: string) => (id.length > 8 ? `${id.substring(0, 8)}...` : id);

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2; // +1 for 0-index, +1 for header row
      const rawId = row['ID'];
      const subId = rawId ? String(rawId).trim() : '';

      if (!subId) {
        skippedRows.push({ row: rowNum, id: null, reason: 'Blank ID column — row skipped' });
        continue;
      }

      try {
        const updateData: any = {};

        const parseMoney = (field: string, label: string) => {
          if (row[field] === undefined || row[field] === '') return;
          const n = Number(row[field]);
          if (Number.isNaN(n)) throw new Error(`Invalid ${label}: "${row[field]}"`);
          return n;
        };

        const price = parseMoney('Price', 'Price');
        if (price !== undefined) updateData.subscriptionPrice = price;
        const nextRenewalPrice = parseMoney('Next_Renewal_Price', 'Next_Renewal_Price');
        if (nextRenewalPrice !== undefined) updateData.nextRenewalPrice = nextRenewalPrice;
        const cost = parseMoney('Cost', 'Cost');
        if (cost !== undefined) updateData.costPrice = cost;

        if (row['Start_Date']) {
          const d = parseDateString(row['Start_Date']);
          if (d) updateData.startDate = d;
          else throw new Error(`Invalid Start_Date: "${row['Start_Date']}"`);
        }
        if (row['End_Date']) {
          const d = parseDateString(row['End_Date']);
          if (d) updateData.endDate = d;
          else throw new Error(`Invalid End_Date: "${row['End_Date']}"`);
        }

        if (row['Status']) {
          let st = row['Status'].trim();
          if (/^suspend(ed)?$/i.test(st)) st = 'Suspended';
          if (/^cancel(led)?$/i.test(st)) st = 'Cancelled';
          if (/^expire(d)?$/i.test(st)) st = 'Expired';
          if (/^active$/i.test(st)) st = 'Active';
          if (/^pending$/i.test(st)) st = 'Pending';
          if (/^inactive$/i.test(st)) st = 'Suspended';
          if (/^expiring\s*soon$/i.test(st)) st = 'Expiring_Soon';

          if (validStatuses.includes(st)) {
            updateData.lifecycleStatus = st as SubscriptionLifecycleStatus;
          } else {
             throw new Error(`Invalid Status: "${row['Status']}"`);
          }
        }

        if (Object.keys(updateData).length === 0) {
          skippedRows.push({
            row: rowNum, id: subId,
            reason: 'No recognized columns had values — nothing to update',
          });
          continue;
        }

        await this.prisma.subscription.update({
          where: { id: subId },
          data: updateData,
        });
        updatedCount++;
      } catch (err: unknown) {
        let reason: string;
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
          reason = `Subscription ID not found in database: ${subId}`;
        } else {
          reason = err instanceof Error ? err.message : String(err);
        }
        errorRows.push({ row: rowNum, id: subId, reason });
      }
    }

    const importLog = await this.prisma.csvImportLog.create({
      data: {
        importType: 'subscriptions_bulk_update',
        fileName: fileName ?? undefined,
        totalRows: rows.length,
        updatedCount,
        skippedCount: skippedRows.length,
        errorCount: errorRows.length,
        skippedRows: skippedRows as unknown as Prisma.InputJsonValue,
        errorRows: errorRows as unknown as Prisma.InputJsonValue,
        createdBy: createdBy ?? undefined,
      },
    });

    this.logger.log(
      `CSV import (${importLog.id}): ${rows.length} rows → ${updatedCount} updated, ${skippedRows.length} skipped, ${errorRows.length} errors`,
    );

    const fmt = (r: { row: number; id: string | null; reason: string }) =>
      r.id ? `Row ${r.row} (ID ${shortId(r.id)}): ${r.reason}` : `Row ${r.row}: ${r.reason}`;

    return {
      success: true,
      importLogId: importLog.id,
      totalRows: rows.length,
      updatedCount,
      skippedCount: skippedRows.length,
      errorCount: errorRows.length,
      skipped: skippedRows.length > 0 ? skippedRows.map(fmt) : undefined,
      errors: errorRows.length > 0 ? errorRows.map(fmt) : undefined,
    };
  }

  // ------------------------------------------------------------------
  // CSV Import Logs — audit trail (see csv_import_logs / CsvImportLog)
  // ------------------------------------------------------------------
  async listImportLogs(limit = 20) {
    return this.prisma.csvImportLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true, importType: true, fileName: true,
        totalRows: true, updatedCount: true, createdCount: true, enrichedCount: true,
        skippedCount: true, errorCount: true,
        createdBy: true, createdAt: true,
      },
    });
  }

  async getImportLog(id: string) {
    const log = await this.prisma.csvImportLog.findUnique({ where: { id } });
    if (!log) throw new NotFoundException(`Import log ${id} not found`);
    return log;
  }

  /** CSV of just the error rows for a given import log — for the user to fix and re-upload. */
  async getImportLogErrorsCsv(id: string): Promise<string> {
    const log = await this.getImportLog(id);
    const errorRows = (log.errorRows as unknown as { row: number; id: string | null; reason: string }[] | null) ?? [];
    const skippedRows = (log.skippedRows as unknown as { row: number; id: string | null; reason: string }[] | null) ?? [];
    const warningRows = (log.warningRows as unknown as { row: number; id: string | null; reason: string }[] | null) ?? [];

    const csvData = [
      ...errorRows.map((r) => ({ Row: r.row, ID: r.id ?? '', Type: 'Error', Reason: r.reason })),
      ...warningRows.map((r) => ({ Row: r.row, ID: r.id ?? '', Type: 'Warning', Reason: r.reason })),
      ...skippedRows.map((r) => ({ Row: r.row, ID: r.id ?? '', Type: 'Skipped', Reason: r.reason })),
    ].sort((a, b) => a.Row - b.Row);

    return Papa.unparse(csvData);
  }

  // ------------------------------------------------------------------
  // CSV Bulk-CREATE importer (Track A) — distinct from the update-only importCsv.
  // Resolves Zoho customer/item refs, auto-creates domains, feeds the shared
  // applyImportItem core, and reports created / enriched / warnings / errors.
  // ------------------------------------------------------------------
  async importCreateCsv(fileBuffer: Buffer, fileName?: string, createdBy?: string) {
    const csvString = fileBuffer.toString('utf-8');
    const parsed = Papa.parse(csvString, { header: true, skipEmptyLines: true });
    if (parsed.errors.length > 0) {
      throw new BadRequestException(`CSV Parsing Error: ${parsed.errors[0].message}`);
    }
    const rows = parsed.data as Record<string, string>[];

    let createdCount = 0;
    let enrichedCount = 0;
    const warningRows: { row: number; id: string | null; reason: string }[] = [];
    const errorRows: { row: number; id: string | null; reason: string }[] = [];

    // Header accessor tolerant of spacing/casing/underscores ("Item Name" == "item_name").
    const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '');
    const get = (row: Record<string, string>, ...names: string[]): string => {
      for (const n of names) if (row[n] !== undefined) return String(row[n]).trim();
      for (const n of names) {
        const key = Object.keys(row).find((k) => norm(k) === norm(n));
        if (key) return String(row[key]).trim();
      }
      return '';
    };

    // Org resolution — default to the single active org when no column is given.
    const activeOrgs = await this.prisma.organization.findMany({
      where: { isActive: true },
      select: { id: true, name: true, zohoOrgId: true, baseCurrency: true },
    });
    const orgCache = new Map<string, string | null>();
    const resolveOrg = (orgVal: string): string | null => {
      if (!orgVal) return activeOrgs.length === 1 ? activeOrgs[0].id : null;
      if (orgCache.has(orgVal)) return orgCache.get(orgVal) ?? null;
      const m = activeOrgs.find(
        (o) => norm(o.name) === norm(orgVal) || o.zohoOrgId === orgVal,
      );
      orgCache.set(orgVal, m?.id ?? null);
      return m?.id ?? null;
    };

    const seenKeys = new Set<string>(); // intra-file duplicate detection

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2; // +1 for 0-index, +1 for header row
      const custNumber = get(row, 'Customer Number');
      const domainName = get(row, 'Domain Name');
      const itemKey    = get(row, 'Item ID', 'SKU', 'Item SKU');
      const itemName   = get(row, 'Item Name');
      const label = domainName || custNumber || `row ${rowNum}`;

      try {
        if (!custNumber) throw new Error('Missing Customer Number');
        if (!domainName) throw new Error('Missing Domain Name');
        if (!itemKey && !itemName) throw new Error('Missing Item (need Item ID/SKU or Item Name)');

        // Organization
        const orgId = resolveOrg(get(row, 'Organization', 'Org'));
        if (!orgId) {
          throw new Error(
            get(row, 'Organization', 'Org')
              ? `Organization not found: "${get(row, 'Organization', 'Org')}"`
              : 'Multiple active organizations — add an "Organization" column',
          );
        }

        // Customer — resolve Customer Number (Zoho contact_number in cache.extra)
        const custMatches = await this.prisma.zohoCache.findMany({
          where: {
            organizationId: orgId, entityType: 'customer',
            extra: { path: ['contact_number'], equals: custNumber },
          },
          take: 2,
        });
        if (custMatches.length === 0) throw new Error(`Customer Number "${custNumber}" not found in Zoho cache — sync Zoho first`);
        if (custMatches.length > 1)  throw new Error(`Customer Number "${custNumber}" is ambiguous (matches ${custMatches.length})`);
        const customer = custMatches[0];

        // Item — prefer ID/SKU, else fall back to Name
        let item: { zohoId: string; displayName: string | null } | null = null;
        if (itemKey) {
          item = await this.prisma.zohoCache.findFirst({
            where: {
              organizationId: orgId, entityType: 'item',
              OR: [{ zohoId: itemKey }, { extra: { path: ['sku'], equals: itemKey } }],
            },
          });
          if (!item) throw new Error(`Item ID/SKU "${itemKey}" not found in Zoho cache`);
        } else {
          const itemMatches = await this.prisma.zohoCache.findMany({
            where: { organizationId: orgId, entityType: 'item', displayName: { equals: itemName, mode: 'insensitive' } },
            take: 2,
          });
          if (itemMatches.length === 0) throw new Error(`Item Name "${itemName}" not found in Zoho cache`);
          if (itemMatches.length > 1)  throw new Error(`Item Name "${itemName}" is ambiguous — use an Item ID/SKU column`);
          item = itemMatches[0];
        }

        // Billing cycle
        const cycleRaw = get(row, 'Billing Cycle', 'Subs Period');
        if (!cycleRaw) throw new Error('Missing Billing Cycle');
        const billingCycle = this.mapBillingCycleLabel(cycleRaw);
        if (!billingCycle) throw new Error(`Unrecognized Billing Cycle: "${cycleRaw}"`);

        // Dates
        const startRaw = get(row, 'Start Date');
        const endRaw   = get(row, 'End Date');
        if (!startRaw) throw new Error('Missing Start Date');
        if (!endRaw)   throw new Error('Missing End Date');
        const startDate = this.parseFlexibleDate(startRaw);
        const endDate   = this.parseFlexibleDate(endRaw);
        if (!startDate) throw new Error(`Invalid Start Date: "${startRaw}"`);
        if (!endDate)   throw new Error(`Invalid End Date: "${endRaw}"`);
        if (endDate < startDate) throw new Error(`End Date (${endRaw}) is before Start Date (${startRaw})`);

        // Price / quantity / cost
        const priceRaw = get(row, 'Price');
        if (priceRaw === '') throw new Error('Missing Price');
        const price = Number(priceRaw);
        if (Number.isNaN(price) || price < 0) throw new Error(`Invalid Price: "${priceRaw}"`);
        const qtyRaw = get(row, 'Quantity', 'Qty');
        const quantity = qtyRaw === '' ? 1 : Number(qtyRaw);
        if (Number.isNaN(quantity) || quantity <= 0) throw new Error(`Invalid Quantity: "${qtyRaw}"`);
        const costRaw = get(row, 'Cost', 'Cost Price');
        const costPrice = costRaw === '' ? 0 : Number(costRaw);
        if (Number.isNaN(costPrice) || costPrice < 0) throw new Error(`Invalid Cost: "${costRaw}"`);

        // Currency — must match the customer's Zoho currency when provided; else default to it.
        const baseCurrency = (activeOrgs.find((o) => o.id === orgId)?.baseCurrency ?? 'INR').toUpperCase();
        const custCurrency = ((customer.extra as { currency_code?: string } | null)?.currency_code ?? '').toUpperCase();
        const providedCurrency = get(row, 'Currency').toUpperCase();
        if (providedCurrency && custCurrency && providedCurrency !== custCurrency) {
          throw new Error(`Currency ${providedCurrency} does not match customer's Zoho currency ${custCurrency} — fix the row or leave Currency blank`);
        }
        const currency = providedCurrency || custCurrency || baseCurrency;
        const rateRaw = get(row, 'Exchange Rate', 'ExchangeRate', 'Rate');
        const exchangeRate = rateRaw === '' ? (currency === baseCurrency ? 1 : 0) : Number(rateRaw);
        if (Number.isNaN(exchangeRate) || exchangeRate < 0) throw new Error(`Invalid Exchange Rate: "${rateRaw}"`);

        // Soft warnings (row still imports)
        const warnings: string[] = [];
        if (currency !== baseCurrency && exchangeRate === 0) {
          warnings.push(`Currency ${currency} has no exchange rate — ${baseCurrency}-equivalent will be unavailable (add an "Exchange Rate" column)`);
        }
        if (billingCycle !== BillingCycle.one_time) {
          const spanCycle = this.cycleFromSpan(startDate, endDate);
          if (spanCycle !== billingCycle) {
            const days = Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000);
            warnings.push(`Billing Cycle "${cycleRaw}" doesn't match the ${days}-day term (looks ${spanCycle})`);
          }
        }
        const dupKey = `${orgId}::${customer.zohoId}::${item.zohoId}::${domainName.toLowerCase()}`;
        if (seenKeys.has(dupKey)) warnings.push('Duplicate of an earlier row in this file');
        seenKeys.add(dupKey);

        // Feed the shared core (handles domain auto-create + dedup + create/enrich)
        const dto: ImportSubscriptionDto = {
          organizationId:    orgId,
          zohoCustomerId:    customer.zohoId,
          zohoCustomerName:  customer.displayName ?? undefined,
          zohoItemId:        item.zohoId,
          zohoItemName:      item.displayName ?? undefined,
          domainName,
          quantity,
          subscriptionPrice: price,
          costPrice,
          billingCycle,
          currency,
          exchangeRate,
          startDate:         this.formatDate(startDate),
          endDate:           this.formatDate(endDate),
        };
        const outcome = await this.applyImportItem(dto, {
          lifecycleStatusOnCreate: this.computeLifecycleFromEnd(endDate),
        });

        if (outcome === 'created')       createdCount++;
        else if (outcome === 'enriched') enrichedCount++;
        else warnings.push('Subscription already exists (org+customer+item+domain) — not re-created');

        if (warnings.length) warningRows.push({ row: rowNum, id: label, reason: warnings.join('; ') });
      } catch (err) {
        errorRows.push({ row: rowNum, id: label, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    const importLog = await this.prisma.csvImportLog.create({
      data: {
        importType:   'subscriptions_bulk_create',
        fileName:     fileName ?? undefined,
        totalRows:    rows.length,
        createdCount,
        enrichedCount,
        errorCount:   errorRows.length,
        warningRows:  warningRows as unknown as Prisma.InputJsonValue,
        errorRows:    errorRows as unknown as Prisma.InputJsonValue,
        createdBy:    createdBy ?? undefined,
      },
    });

    this.logger.log(
      `CSV create import (${importLog.id}): ${rows.length} rows → ${createdCount} created, ${enrichedCount} enriched, ${warningRows.length} warnings, ${errorRows.length} errors`,
    );

    const fmt = (r: { row: number; id: string | null; reason: string }) =>
      r.id ? `Row ${r.row} (${r.id}): ${r.reason}` : `Row ${r.row}: ${r.reason}`;

    return {
      success: true,
      importLogId: importLog.id,
      totalRows: rows.length,
      createdCount,
      enrichedCount,
      warningCount: warningRows.length,
      errorCount: errorRows.length,
      warnings: warningRows.length ? warningRows.map(fmt) : undefined,
      errors: errorRows.length ? errorRows.map(fmt) : undefined,
    };
  }

  /** Parse DD-MM-YYYY, DD/MM/YYYY, or ISO date strings. */
  private parseFlexibleDate(dateStr: string): Date | null {
    if (!dateStr) return null;
    if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(dateStr)) {
      const [d, m, y] = dateStr.split(/[-/]/).map((p) => parseInt(p, 10));
      const dt = new Date(y, m - 1, d);
      if (!isNaN(dt.getTime())) return dt;
    }
    const dt2 = new Date(dateStr);
    return isNaN(dt2.getTime()) ? null : dt2;
  }

  /** Map a friendly billing-cycle label to the BillingCycle enum (null if unknown). */
  private mapBillingCycleLabel(raw: string): BillingCycle | null {
    switch (raw.trim().toLowerCase().replace(/\s+/g, ' ')) {
      case 'monthly': case 'month':                                  return BillingCycle.monthly;
      case 'quarterly': case 'quarter':                              return BillingCycle.quarterly;
      case 'half yearly': case 'half-yearly': case 'halfyearly':
      case 'semi annual': case 'semi-annual':                        return BillingCycle.half_yearly;
      case 'annual': case 'annually': case 'yearly': case '1 year': case 'year': return BillingCycle.annual;
      case 'biennial': case '2 years': case '2 year':                return BillingCycle.biennial;
      case 'triennial': case '3 years': case '3 year':               return BillingCycle.triennial;
      case 'one time': case 'onetime': case 'one-time':              return BillingCycle.one_time;
      default: return null;
    }
  }

  /** Infer a billing cycle from the term length (for the CSV cycle-mismatch warning). */
  private cycleFromSpan(start: Date, end: Date): BillingCycle {
    const days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
    if (days <= 35)  return BillingCycle.monthly;
    if (days <= 95)  return BillingCycle.quarterly;
    if (days <= 190) return BillingCycle.half_yearly;
    if (days <= 370) return BillingCycle.annual;
    if (days <= 740) return BillingCycle.biennial;
    return BillingCycle.triennial;
  }

  /**
   * Build Prisma `where` conditions for lifecycle status filtering.
   * Active / Expiring_Soon / Expired are computed from endDate so stale DB values are bypassed.
   * Cancelled, Suspended, Pending are manually set and use the stored field.
   */
  private buildLifecycleWhere(status?: string, expiringDays?: number, expiringOn?: string): Record<string, unknown> {
    // Use UTC midnight so date comparisons align with how Zoho date-strings are stored
    // (new Date('YYYY-MM-DD') is always parsed as UTC midnight by the JS spec).
    // Using setHours() on an IST server would shift the boundary by -5:30h, causing
    // "yesterday" subscriptions to bleed into the "expiring" filter window.
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const soonCutoff = new Date(today); soonCutoff.setUTCDate(soonCutoff.getUTCDate() + 30);
    const result: Record<string, unknown> = {};
    const dateStatuses = new Set(['Active', 'Expiring_Soon', 'Expired']);

    if (status) {
      if (status === 'Expired') {
        result.endDate = { lt: today };
        result.lifecycleStatus = { notIn: ['Cancelled', 'Suspended'] };
      } else if (status === 'Expiring_Soon') {
        result.endDate = { gte: today, lte: soonCutoff };
        result.lifecycleStatus = { notIn: ['Cancelled', 'Suspended'] };
      } else if (status === 'Active') {
        result.endDate = { gt: soonCutoff };
        result.lifecycleStatus = { notIn: ['Cancelled', 'Suspended'] };
      } else {
        // Cancelled, Pending, Suspended — use stored field directly
        result.lifecycleStatus = status;
      }
    } else {
      // No explicit filter — hide Cancelled by default (Suspended stays visible)
      result.lifecycleStatus = { not: 'Cancelled' };
    }

    if (expiringDays) {
      const cutoff = new Date(today);
      cutoff.setUTCDate(cutoff.getUTCDate() + expiringDays);
      result.endDate = { gte: today, lte: cutoff };
      if (!status || dateStatuses.has(status)) {
        result.lifecycleStatus = { notIn: ['Cancelled', 'Suspended'] };
      }
    }

    // expiringOn: match subscriptions expiring on a specific calendar date.
    // "YYYY-MM-DD" is parsed as UTC midnight, so gte/lt gives the full day window.
    if (expiringOn) {
      const onDate = new Date(expiringOn);
      const nextDay = new Date(onDate);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      result.endDate = { gte: onDate, lt: nextDay };
      if (!status || dateStatuses.has(status)) {
        result.lifecycleStatus = { notIn: ['Cancelled', 'Suspended'] };
      }
    }

    return result;
  }

  /** Lifecycle status from the end date: Expired / Expiring_Soon (≤30d) / Active. */
  private computeLifecycleFromEnd(endDate: Date): SubscriptionLifecycleStatus {
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const soon = new Date(now); soon.setDate(soon.getDate() + 30);
    if (endDate < now)  return 'Expired' as SubscriptionLifecycleStatus;
    if (endDate <= soon) return 'Expiring_Soon' as SubscriptionLifecycleStatus;
    return 'Active' as SubscriptionLifecycleStatus;
  }

  // Helper formatting Date to YYYY-MM-DD
  private formatDate(date: Date): string {
    return date.toISOString().split('T')[0];
  }

  /** Fetch the Zoho item description from the local cache. Returns '' if missing or cache not synced. */
  private async getZohoItemDesc(orgId: string, itemId: string | null): Promise<string> {
    if (!itemId) return '';
    const row = await this.prisma.zohoCache.findUnique({
      where: { uq_zoho_cache_entity: { organizationId: orgId, entityType: 'item', zohoId: itemId } },
      select: { extra: true },
    });
    return ((row?.extra as Record<string, unknown>)?.description as string) ?? '';
  }

  /**
   * Fill blank placeholders in a Zoho item description in-place.
   * Matches lines like "Domain Name:  " or "Subscription Period:  " (value is whitespace-only).
   * Returns which placeholders were filled so callers know what NOT to append separately.
   */
  private fillZohoDescPlaceholders(
    zohoDesc: string,
    domainName: string,
    periodValue: string,
  ): { desc: string; domainFilled: boolean; periodFilled: boolean } {
    let desc = zohoDesc;

    const domainReplaced = desc.replace(/^(Domain Name:)([ \t]*)$/m, `$1 ${domainName}`);
    const domainFilled = domainReplaced !== desc;
    desc = domainReplaced;

    const periodReplaced = desc.replace(/^(Subscription Period:)([ \t]*)$/m, `$1 ${periodValue}`);
    const periodFilled = periodReplaced !== desc;
    desc = periodReplaced;

    return { desc, domainFilled, periodFilled };
  }

  /** Human-readable DD/MM/YYYY (Indian format) for descriptions — NOT for Zoho date fields (those need ISO). */
  private formatDateDMY(date: Date): string {
    const [y, m, d] = this.formatDate(date).split('-');
    return `${d}/${m}/${y}`;
  }

  /**
   * Zoho "Subs Period" dropdown label for a billing cycle. Prefer the org's live
   * option labels (getBillingOptions); this static map is the fallback for when that
   * metadata is empty, so the field never silently drops. NOTE: annual → "Yearly".
   */
  private billingCycleZohoLabel(cycle: string): string {
    const map: Record<string, string> = {
      monthly: 'Monthly', quarterly: 'Quarterly', half_yearly: 'Half Yearly',
      annual: 'Yearly', biennial: 'Biennial', triennial: 'Triennial', one_time: 'One-Time',
    };
    return map[cycle] ?? cycle;
  }

  /**
   * Throw a ConflictException if a non-Cancelled subscription already exists for the same
   * customer + domain + item. The item is matched by exact Zoho item id OR (fallback) by
   * normalized item name, so a renamed / re-created Zoho item still counts as the same line.
   */
  private async assertNoDuplicateSubscription(
    domainId: string,
    zohoCustomerId: string,
    zohoItemId: string,
    zohoItemName?: string | null,
    excludeSubscriptionId?: string,
  ): Promise<void> {
    const normName = (s?: string | null) => (s ?? '').trim().toLowerCase();
    const siblings = await this.prisma.subscription.findMany({
      where: {
        domainId,
        zohoCustomerId,
        lifecycleStatus: { not: 'Cancelled' },
        ...(excludeSubscriptionId && { id: { not: excludeSubscriptionId } }),
      },
      select: {
        subscriptionNumber: true, zohoItemId: true, zohoItemName: true,
        lifecycleStatus: true, domain: { select: { domainName: true } },
      },
    });
    const needle = normName(zohoItemName);
    const dup = siblings.find(
      (s) => s.zohoItemId === zohoItemId || (!!needle && normName(s.zohoItemName) === needle),
    );
    if (dup) {
      throw new ConflictException(
        `This item already has an active subscription (${dup.subscriptionNumber}, ${dup.lifecycleStatus}) ` +
        `on ${dup.domain.domainName} for this customer. Renew or edit it instead of creating a duplicate.`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Create (from UI manually)
  // ------------------------------------------------------------------
  async create(dto: CreateSubscriptionDto, user: AuthUser) {
    let domainId = dto.domainId;

    if (!domainId && dto.domainName) {
      // Match case- and whitespace-insensitively so "ecleanegreen.in" never gets a
      // second domain row because of a stray space or capital letter.
      const domainName = dto.domainName.trim();
      let domain = await this.prisma.domain.findFirst({
        where: {
          organizationId: dto.organizationId,
          zohoCustomerId: dto.zohoCustomerId,
          domainName: { equals: domainName, mode: 'insensitive' },
        },
      });
      if (!domain) {
        domain = await this.prisma.domain.create({
          data: {
            domainName,
            organizationId: dto.organizationId,
            zohoCustomerId: dto.zohoCustomerId,
            zohoCustomerName: dto.zohoCustomerName,
          },
        });
      }
      domainId = domain.id;
    }

    if (!domainId) {
      throw new BadRequestException('Either domainId or domainName must be provided');
    }

    // Guard against duplicates: a given customer + domain + item should have at most one
    // live subscription — renew/update the existing one instead of adding a second row.
    // Cancelled subscriptions don't count (a fresh one may legitimately follow a cancel).
    await this.assertNoDuplicateSubscription(domainId, dto.zohoCustomerId, dto.zohoItemId, dto.zohoItemName);

    // Origin quote for the Fresh order-history entry: the internal QQ number, plus
    // the Zoho Proforma (estimate) when the quote went through the proforma path
    // (quoteId stays null for a fresh conversion — the proforma lives in proforma_id).
    const originQuote = dto.originQuickQuoteId
      ? await this.prisma.quickQuote.findUnique({
          where: { id: dto.originQuickQuoteId },
          select: { quoteNumber: true, zohoProformaId: true, zohoProformaNumber: true, proformaCreatedAt: true },
        })
      : null;

    const subscriptionNumber = await this.settings.generateNumber(
      dto.organizationId,
      'subscription',
      new Date(dto.startDate),
    );

    const sub = await this.prisma.$transaction(async (tx) => {
      const createdSub = await tx.subscription.create({
        data: {
          subscriptionNumber,
          organizationId:    dto.organizationId,
          domainId:          domainId,
          zohoCustomerId:    dto.zohoCustomerId,
          zohoCustomerName:  dto.zohoCustomerName,
          zohoItemId:        dto.zohoItemId,
          zohoItemName:      dto.zohoItemName,
          originLeadId:      dto.originLeadId,
          originQuickQuoteId: dto.originQuickQuoteId,
          quantity:          dto.quantity,
          subscriptionPrice: dto.subscriptionPrice,
          nextRenewalPrice:  dto.nextRenewalPrice,
          costPrice:         dto.costPrice ?? 0,
          billingCycle:      dto.billingCycle,
          startDate:         new Date(dto.startDate),
          endDate:           new Date(dto.endDate),
          nextRenewalDate:   dto.nextRenewalDate ? new Date(dto.nextRenewalDate) : null,
          autoRenew:         dto.autoRenew ?? false,
          subscriptionCategory: dto.subscriptionCategory ?? null,
          notes:             dto.notes,
          // Lifecycle status (defaults to Pending in schema when omitted)
          ...(dto.lifecycleStatus && { lifecycleStatus: dto.lifecycleStatus }),
          // Invoice linkage
          ...(dto.lastInvoiceId     && { lastInvoiceId: dto.lastInvoiceId }),
          ...(dto.lastInvoiceNumber && { lastInvoiceNumber: dto.lastInvoiceNumber }),
          ...(dto.lastInvoiceDate   && { lastInvoiceDate: new Date(dto.lastInvoiceDate) }),
        },
        include: { organization: true, domain: true },
      });

      // Fresh order entry → the detail page's Order History shows the original
      // quote + invoice, not just renewals/pro-rata.
      if (dto.lastInvoiceId || dto.originQuickQuoteId) {
        await tx.renewalHistory.create({
          data: {
            subscriptionId:   createdSub.id,
            organizationId:   createdSub.organizationId,
            domainId:         createdSub.domainId,
            businessType:     'Fresh',
            billingCycle:     createdSub.billingCycle,
            serviceStartDate: createdSub.startDate,
            serviceEndDate:   createdSub.endDate,
            quantity:         dto.quantity,
            sellingPrice:     dto.subscriptionPrice,
            costPrice:        dto.costPrice ?? 0,
            subtotalAmount:   dto.quantity * dto.subscriptionPrice,
            currency:         createdSub.currency,
            renewalStatus:    dto.lastInvoiceId ? 'Invoiced' : 'Quoted',
            quoteNumber:      originQuote?.quoteNumber,
            // Zoho Proforma (estimate) when the fresh quote used the proforma path.
            proformaId:       originQuote?.zohoProformaId,
            proformaNumber:   originQuote?.zohoProformaNumber,
            proformaDate:     originQuote?.proformaCreatedAt ?? undefined,
            invoiceId:        dto.lastInvoiceId,
            invoiceNumber:    dto.lastInvoiceNumber,
            invoiceDate:      dto.lastInvoiceDate ? new Date(dto.lastInvoiceDate) : null,
          },
        });
      }

      return createdSub;
    });

    await this.auditLogs.logAction({
      entityType: 'subscription',
      entityId: sub.id,
      action: 'create',
      changeSummary: `Subscription ${sub.subscriptionNumber} created manually for domain ${sub.domain.domainName}`,
      newValue: sub,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    return sub;
  }

  // ------------------------------------------------------------------
  // Batch check — does a subscription already exist for each candidate?
  // Called by the import page after grouping to populate the Status column.
  // ------------------------------------------------------------------
  async batchCheck(items: Array<{ key: string; organizationId: string; zohoCustomerId: string; zohoItemId: string; domainName: string; zohoItemName?: string }>) {
    if (!items.length) return {};

    // Domain names are matched case- AND whitespace-insensitively: Zoho custom-field
    // values sometimes carry a stray leading/trailing space ("beetatissues.in "), which
    // must not break matching against the cleanly-stored domain.
    const normDomain = (s?: string | null) => (s ?? '').trim().toLowerCase();

    // Phase 1: fetch domains for the distinct (org, customer) pairs in this batch, then
    // match the domain name in memory (trimmed) — so a stray space on either the incoming
    // candidate OR the stored record still resolves.
    const seenPairs = new Set<string>();
    const orgCustPairs: Array<{ organizationId: string; zohoCustomerId: string }> = [];
    for (const i of items) {
      const k = `${i.organizationId} ${i.zohoCustomerId}`;
      if (!seenPairs.has(k)) { seenPairs.add(k); orgCustPairs.push({ organizationId: i.organizationId, zohoCustomerId: i.zohoCustomerId }); }
    }
    const domains = await this.prisma.domain.findMany({
      where: { OR: orgCustPairs },
      select: { id: true, domainName: true, organizationId: true, zohoCustomerId: true },
    });

    if (!domains.length) return Object.fromEntries(items.map((i) => [i.key, null]));

    // Build lookup: "orgId:customerId:trimmedDomain" → domainId
    const domainIdMap = new Map(
      domains.map((d) => [`${d.organizationId}:${d.zohoCustomerId}:${normDomain(d.domainName)}`, d.id]),
    );

    // Phase 2: fetch ALL subscriptions for matched domains (not filtered by itemId).
    // This lets Phase 3 fall back to item-name matching when the same product was
    // re-created in Zoho under a different item ID.
    const domainIds = domains.map((d) => d.id);
    const subs = await this.prisma.subscription.findMany({
      where: { domainId: { in: domainIds } },
      select: {
        id: true, subscriptionNumber: true,
        lifecycleStatus: true, processStatus: true,
        startDate: true, endDate: true,
        quantity: true, subscriptionPrice: true,
        billingCycle: true, autoRenew: true,
        currency: true, exchangeRate: true,
        zohoItemId: true, zohoItemName: true,
        zohoCustomerId: true,
        lastQuoteNumber: true, lastInvoiceNumber: true,
        subscriptionCategory: true,
        domainId: true,
      },
    });

    // Alias resolver — maps (orgId, itemId, itemName) to a canonical item id, folding
    // the item-level alias names + alias item-ids configured in Settings → Items.
    // This is what keeps a renamed / re-created Zoho item matching its subscription.
    const orgIds = [...new Set(items.map((i) => i.organizationId))];
    const resolveItem = await this.zoho.buildItemAliasResolver(orgIds);
    const normName = (s?: string | null) => (s ?? '').trim().toLowerCase();

    // Phase 3: match in three levels, tried one-by-one (most reliable first):
    //   1. ZohoItemID  — exact item_id, OR same canonical id via alias item-ids
    //   2. Item Alias  — canonical ids agree once alias names/ids are folded in
    //   3. Item Name   — normalized item name equality (direct or via alias names)
    const result: Record<string, object | null> = {};
    for (const item of items) {
      const domainId = domainIdMap.get(`${item.organizationId}:${item.zohoCustomerId}:${normDomain(item.domainName)}`);
      if (!domainId) { result[item.key] = null; continue; }

      const domainSubs = subs.filter((s) => s.domainId === domainId && s.zohoCustomerId === item.zohoCustomerId);

      // Level 1 — exact item id.
      let match = domainSubs.find((s) => s.zohoItemId === item.zohoItemId);
      let matchType: 'exact' | 'alias' | 'name' = 'exact';

      // Level 2 — alias: canonical item ids agree (covers renamed-with-new-id items).
      if (!match) {
        const itemCanon = resolveItem(item.organizationId, item.zohoItemId, item.zohoItemName);
        match = domainSubs.find(
          (s) => resolveItem(item.organizationId, s.zohoItemId, s.zohoItemName) === itemCanon,
        );
        if (match) matchType = 'alias';
      }

      // Level 3 — item name (direct equality; alias names already covered by Level 2).
      if (!match && item.zohoItemName) {
        const needle = normName(item.zohoItemName);
        match = domainSubs.find((s) => normName(s.zohoItemName) === needle);
        if (match) matchType = 'name';
      }

      result[item.key] = match ? {
        id:                   match.id,
        subscriptionNumber:   match.subscriptionNumber,
        lifecycleStatus:      match.lifecycleStatus,
        processStatus:        match.processStatus,
        startDate:            match.startDate.toISOString().split('T')[0],
        endDate:              match.endDate.toISOString().split('T')[0],
        quantity:             Number(match.quantity),
        subscriptionPrice:    Number(match.subscriptionPrice),
        billingCycle:         match.billingCycle,
        autoRenew:            match.autoRenew,
        currency:             match.currency ?? 'INR',
        exchangeRate:         Number(match.exchangeRate ?? 1),
        zohoItemId:           match.zohoItemId,
        zohoItemName:         match.zohoItemName ?? '',
        lastQuoteNumber:      match.lastQuoteNumber,
        lastInvoiceNumber:    match.lastInvoiceNumber,
        subscriptionCategory: match.subscriptionCategory,
        matchType,
      } : null;
    }
    return result;
  }

  // ------------------------------------------------------------------
  // Add history entries to an existing subscription without creating a new one.
  // Designed for Pro-rata invoices: the subscription already exists, but the
  // billing event wasn't recorded in renewalHistory.
  // ------------------------------------------------------------------
  async addImportHistory(
    subscriptionId: string,
    history: ImportInvoiceRefDto[],
  ): Promise<{ added: number }> {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: { id: true, organizationId: true, domainId: true, billingCycle: true },
    });
    if (!sub) throw new NotFoundException(`Subscription ${subscriptionId} not found`);

    const added = await this.backfillHistory(
      sub.id,
      sub.organizationId,
      sub.domainId,
      sub.billingCycle,
      history,
    );
    return { added };
  }

  // ------------------------------------------------------------------
  // Import from Zoho invoices — grouped, idempotent, with history backfill
  // ------------------------------------------------------------------
  async importGrouped(items: ImportSubscriptionDto[]) {
    let created = 0;
    let enriched = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const item of items) {
      try {
        const outcome = await this.applyImportItem(item);
        if (outcome === 'created')       created++;
        else if (outcome === 'enriched') enriched++;
        else                             skipped++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${item.domainName} / ${item.zohoItemName ?? item.zohoItemId}: ${msg}`);
      }
    }

    this.logger.log(
      `Import complete: ${created} created, ${enriched} enriched, ${skipped} skipped, ${errors.length} errors`,
    );
    return { created, enriched, skipped, errors };
  }

  /**
   * Import a single grouped subscription item — the shared core behind the
   * "Import from Zoho" wizard and (later) the CSV create-importer.
   *   - Resolves the domain, auto-creating it if missing.
   *   - No matching subscription  → CREATE it + backfill history.
   *   - Matching subscription     → ENRICH it: attach only the history rows it
   *     doesn't already have and refresh the last-invoice snapshot. Never
   *     creates a duplicate.
   * Returns the outcome so the caller can tally created/enriched/skipped.
   */
  /**
   * Bulk-domains quote → one subscription per domain (after the quote is
   * converted to a Zoho invoice). Reuses the CSV-import core (applyImportItem):
   * natural-key dedup, enrich-don't-duplicate, idempotent history. Dates come
   * from the convert step (persisted onto the quote items); the converted
   * invoice is linked as each subscription's last invoice + history row.
   */
  async bulkCreateFromQuote(quoteId: string) {
    const quote = await this.prisma.quickQuote.findUnique({
      where: { id: quoteId },
      include: { items: true, lead: true },
    });
    if (!quote) throw new NotFoundException(`Quote ${quoteId} not found`);
    if (quote.status !== 'Pushed_To_Zoho' || !quote.zohoEstimateId) {
      throw new BadRequestException('Quote abhi convert nahi hui — pehle Create Invoice karo');
    }
    const customerId = quote.zohoCustomerId ?? quote.lead?.convertedToZohoCustomerId;
    if (!customerId) throw new BadRequestException('Zoho customer missing on this quote');
    const customerName = quote.zohoCustomerName ?? quote.lead?.companyName ?? '';

    let created = 0, enriched = 0, skipped = 0;
    const errors: string[] = [];
    const today = new Date();

    for (const item of quote.items) {
      if (!item.isSubscription) continue;
      const rawList = item.domainList as Array<{ domain: string; qty?: number }> | null;
      const domains = Array.isArray(rawList) && rawList.length
        ? rawList
        : item.primaryDomain ? [{ domain: item.primaryDomain, qty: Number(item.quantity) }] : [];
      if (!domains.length) continue;

      if (!item.zohoItemId) {
        errors.push(`${item.itemName}: Zoho item ID missing (quote me item cache se select karke banao)`);
        continue;
      }
      if (!item.billingCycle) {
        errors.push(`${item.itemName}: Subs. Period missing`);
        continue;
      }

      const start = item.serviceStartDate ?? today;
      const end = item.serviceEndDate ?? (() => { const d = new Date(start); d.setFullYear(d.getFullYear() + 1); return d; })();
      const startIso = start.toISOString().split('T')[0];
      const endIso = end.toISOString().split('T')[0];
      const daysLeft = (end.getTime() - today.getTime()) / 86_400_000;
      const lifecycle: SubscriptionLifecycleStatus =
        daysLeft < 0 ? 'Expired' : daysLeft <= 30 ? 'Expiring_Soon' : 'Active';

      for (const d of domains) {
        try {
          if (item.renewedSubscriptionId) {
            const existingSub = await this.prisma.subscription.findUnique({
              where: { id: item.renewedSubscriptionId },
            });
            if (!existingSub) {
              throw new NotFoundException(`Subscription ID ${item.renewedSubscriptionId} not found`);
            }

            const historyData = {
              subscriptionId:   existingSub.id,
              organizationId:   quote.targetOrganizationId,
              domainId:         existingSub.domainId,
              businessType:     BusinessType.Renewal,
              billingCycle:     item.billingCycle,
              serviceStartDate: start,
              serviceEndDate:   end,
              quantity:         d.qty ?? 1,
              sellingPrice:     Number(item.unitPrice),
              subtotalAmount:   (d.qty ?? 1) * Number(item.unitPrice),
              currency:         quote.currency,
              exchangeRate:     existingSub.exchangeRate ?? 1,
              renewalStatus:    'Paid' as const,
              quoteId:          quote.zohoEstimateId,
              quoteNumber:      quote.zohoEstimateNumber,
              quoteDate:        quote.pushedToZohoAt ?? today,
              invoiceId:        quote.zohoEstimateId,
              invoiceNumber:    quote.zohoEstimateNumber,
              invoiceDate:      quote.pushedToZohoAt ?? today,
            };

            const existingHistory = await this.prisma.renewalHistory.findFirst({
              where: { subscriptionId: existingSub.id, quoteId: quote.zohoEstimateId },
            });

            if (!existingHistory) {
              await this.prisma.renewalHistory.create({ data: historyData });
            }

            const nextRenewal = new Date(end);
            nextRenewal.setDate(nextRenewal.getDate() + 1);

            await this.prisma.subscription.update({
              where: { id: existingSub.id },
              data: {
                quantity:          d.qty ?? Number(existingSub.quantity),
                subscriptionPrice: Number(item.unitPrice),
                nextRenewalPrice:  Number(item.unitPrice),
                costPrice:         item.costPrice != null ? Number(item.costPrice) : existingSub.costPrice,
                billingCycle:      item.billingCycle,
                startDate:         start,
                endDate:           end,
                nextRenewalDate:   nextRenewal,
                lifecycleStatus:   lifecycle,
                lastQuoteId:       quote.zohoEstimateId,
                lastQuoteNumber:   quote.zohoEstimateNumber,
                lastQuoteDate:     quote.pushedToZohoAt ?? today,
                lastInvoiceId:     quote.zohoEstimateId,
                lastInvoiceNumber: quote.zohoEstimateNumber,
                lastInvoiceDate:   end,
                processStatus:     'Renewal_Paid',
              },
            });

            enriched++;
          } else {
            const result = await this.applyImportItem({
              organizationId:    quote.targetOrganizationId,
              zohoCustomerId:    customerId,
              zohoCustomerName:  customerName,
              zohoItemId:        item.zohoItemId,
              zohoItemName:      item.itemName,
              domainName:        d.domain,
              quantity:          d.qty ?? 1,
              subscriptionPrice: Number(item.unitPrice),
              costPrice:         item.costPrice != null ? Number(item.costPrice) : undefined,
              billingCycle:      item.billingCycle,
              startDate:         startIso,
              endDate:           endIso,
              lastInvoiceId:     quote.zohoEstimateId,           // converted invoice (field reused)
              lastInvoiceNumber: quote.zohoEstimateNumber ?? undefined,
              currency:          quote.currency,
              history: [{
                invoiceId:     quote.zohoEstimateId,
                invoiceNumber: quote.zohoEstimateNumber ?? undefined,
                invoiceDate:   (quote.pushedToZohoAt ?? today).toISOString().split('T')[0],
                // Zoho Proforma (estimate) when the quote used the proforma path.
                proformaId:     quote.zohoProformaId ?? undefined,
                proformaNumber: quote.zohoProformaNumber ?? undefined,
                startDate:     startIso,
                endDate:       endIso,
                quantity:      d.qty ?? 1,
                price:         Number(item.unitPrice),
                businessType:  'Fresh',
              }],
            }, { lifecycleStatusOnCreate: lifecycle, originQuickQuoteId: quote.id });

            if (result === 'created') created++;
            else if (result === 'enriched') enriched++;
            else skipped++;
          }
        } catch (err) {
          errors.push(`${d.domain}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    this.logger.log(
      `Bulk-create from quote ${quote.quoteNumber}: ${created} created, ${enriched} enriched, ${skipped} skipped, ${errors.length} errors`,
    );
    return { created, enriched, skipped, errors, total: created + enriched + skipped + errors.length };
  }

  private async applyImportItem(
    item: ImportSubscriptionDto,
    opts: { lifecycleStatusOnCreate?: SubscriptionLifecycleStatus; originQuickQuoteId?: string } = {},
  ): Promise<'created' | 'enriched' | 'skipped'> {
    // 1. Resolve / create domain. Match case- AND whitespace-insensitively (Zoho cf values
    //    may carry a stray trailing space or differing case) so the customer never ends up
    //    with two rows for the same domain.
    const domainName = item.domainName.trim();
    let domain = await this.prisma.domain.findFirst({
      where: {
        organizationId: item.organizationId,
        zohoCustomerId: item.zohoCustomerId,
        domainName: { equals: domainName, mode: 'insensitive' },
      },
    });
    if (!domain) {
      domain = await this.prisma.domain.create({
        data: {
          domainName,
          organizationId:   item.organizationId,
          zohoCustomerId:   item.zohoCustomerId,
          zohoCustomerName: item.zohoCustomerName,
        },
      });
    }

    // 2. Natural-key lookup: customer + domain + item. Match the item by exact Zoho id OR
    //    normalized name, so a renamed / re-created Zoho item (new id, same name) enriches
    //    the existing subscription instead of creating a duplicate.
    const normName = (s?: string | null) => (s ?? '').trim().toLowerCase();
    const domainSubs = await this.prisma.subscription.findMany({
      where: {
        organizationId: item.organizationId,
        zohoCustomerId: item.zohoCustomerId,
        domainId:       domain.id,
      },
    });
    const needle = normName(item.zohoItemName);
    const existing = domainSubs.find(
      (s) => s.zohoItemId === item.zohoItemId || (!!needle && normName(s.zohoItemName) === needle),
    );

    // 3a. ENRICH an existing subscription (no duplicate)
    if (existing) {
      const addedHistory = await this.backfillHistory(
        existing.id, item.organizationId, domain.id, item.billingCycle, item.history ?? [],
      );

      // Refresh the last-invoice snapshot only if the incoming term is newer.
      let refreshed = false;
      if (item.lastInvoiceId) {
        const incomingDate = new Date(item.endDate);
        if (!existing.lastInvoiceDate || incomingDate > existing.lastInvoiceDate) {
          await this.prisma.subscription.update({
            where: { id: existing.id },
            data: {
              lastInvoiceId: item.lastInvoiceId,
              ...(item.lastInvoiceNumber && { lastInvoiceNumber: item.lastInvoiceNumber }),
              lastInvoiceDate: incomingDate,
            },
          });
          refreshed = true;
        }
      }

      return addedHistory > 0 || refreshed ? 'enriched' : 'skipped';
    }

    // No existing subscription. For estimate-sourced imports, only create when the
    // quote is Accepted/Invoiced — never materialize a sub from an open/expired proforma.
    if (item.sourceIsEstimate) {
      const st = (item.sourceQuoteStatus ?? '').toLowerCase();
      if (st !== 'accepted' && st !== 'invoiced') return 'skipped';
    }

    // 3b. CREATE a new subscription (current/latest term, Active)
    const nextRenewal = new Date(item.endDate);
    nextRenewal.setDate(nextRenewal.getDate() + 1);

    const subscriptionNumber = await this.settings.generateNumber(
      item.organizationId,
      'subscription',
      new Date(item.startDate),
    );

    const sub = await this.prisma.subscription.create({
      data: {
        subscriptionNumber,
        organizationId:    item.organizationId,
        domainId:          domain.id,
        zohoCustomerId:    item.zohoCustomerId,
        zohoCustomerName:  item.zohoCustomerName,
        zohoItemId:        item.zohoItemId,
        zohoItemName:      item.zohoItemName,
        quantity:          item.quantity,
        subscriptionPrice: item.subscriptionPrice,
        costPrice:         item.costPrice ?? 0,
        billingCycle:      item.billingCycle,
        currency:          item.currency ?? 'INR',
        exchangeRate:      item.exchangeRate ?? 1,
        startDate:         new Date(item.startDate),
        endDate:           new Date(item.endDate),
        nextRenewalDate:   nextRenewal,
        lifecycleStatus:   opts.lifecycleStatusOnCreate ?? 'Active',
        ...(item.lastInvoiceId     && { lastInvoiceId: item.lastInvoiceId }),
        ...(item.lastInvoiceNumber && { lastInvoiceNumber: item.lastInvoiceNumber }),
        lastInvoiceDate:   new Date(item.endDate),
        ...(opts.originQuickQuoteId && { originQuickQuoteId: opts.originQuickQuoteId }),
      },
    });

    await this.backfillHistory(
      sub.id, item.organizationId, domain.id, item.billingCycle, item.history ?? [],
    );
    return 'created';
  }

  /**
   * Insert renewal_history rows for the given past invoices, skipping any whose
   * invoiceId already exists on the subscription (idempotent — safe to re-run).
   * Returns the number of rows actually added.
   */
  async backfillHistory(
    subscriptionId: string,
    organizationId: string,
    domainId: string,
    billingCycle: BillingCycle,
    history: ImportInvoiceRefDto[],
  ): Promise<number> {
    if (!history.length) return 0;

    const existingRows = await this.prisma.renewalHistory.findMany({
      where: { subscriptionId },
      select: { invoiceId: true, quoteId: true },
    });
    // Dedup on whichever id the row carries — invoice-sourced by invoiceId,
    // estimate-sourced (quote-only) by quoteId.
    const seenInvoices = new Set(existingRows.map((r) => r.invoiceId).filter(Boolean) as string[]);
    const seenQuotes   = new Set(existingRows.map((r) => r.quoteId).filter(Boolean) as string[]);

    const fresh = history.filter((h) => {
      if (h.invoiceId) return !seenInvoices.has(h.invoiceId);
      if (h.quoteId)   return !seenQuotes.has(h.quoteId);
      return false; // no identifier → can't dedup safely, skip
    });
    if (!fresh.length) return 0;

    await this.prisma.renewalHistory.createMany({
      data: fresh.map((h) => ({
        subscriptionId,
        organizationId,
        domainId,
        businessType:     this.mapBusinessType(h.businessType),
        billingCycle,
        serviceStartDate: h.startDate ? new Date(h.startDate) : null,
        serviceEndDate:   h.endDate   ? new Date(h.endDate)   : null,
        quantity:         h.quantity ?? null,
        sellingPrice:     h.price ?? null,
        subtotalAmount:   (h.quantity ?? 0) * (h.price ?? 0),
        currency:         h.currency ?? 'INR',
        exchangeRate:     h.exchangeRate ?? 1,
        // Invoice-sourced rows are Paid; quote-only rows are Quoted.
        renewalStatus:    h.invoiceId ? 'Paid' : 'Quoted',
        quoteId:            h.quoteId,
        quoteNumber:        h.quoteNumber,
        quoteDate:          h.quoteDate ? new Date(h.quoteDate) : null,
        proformaId:         h.proformaId,
        proformaNumber:     h.proformaNumber,
        zohoEstimateStatus: h.quoteStatus,
        zohoInvoiceStatus:  h.invoiceStatus,
        invoiceId:        h.invoiceId,
        invoiceNumber:    h.invoiceNumber,
        invoiceDate:      h.invoiceDate ? new Date(h.invoiceDate) : null,
      })),
    });
    // A backfilled paid Pro-rata is history: its licences are not added again.
    await this.prisma.$executeRaw`
      UPDATE renewal_history SET quantity_applied_at = now()
      WHERE subscription_id = ${subscriptionId}::uuid AND business_type = 'Pro-rata'
        AND renewal_status = 'Paid' AND quantity_applied_at IS NULL`;
    return fresh.length;
  }

  // ------------------------------------------------------------------
  // Update
  // ------------------------------------------------------------------
  async update(id: string, dto: UpdateSubscriptionDto, user: AuthUser) {
    const existing = await this.findOne(id);

    // --- Zoho document lookup (if lastQuoteNumber or lastInvoiceNumber provided) ---
    let quoteData: { estimateId: string; estimateNumber: string; date: string } | null = null;
    let invoiceData: { invoiceId: string; invoiceNumber: string; date: string; estimateId?: string } | null = null;

    // Only lookup + create history when the document number has actually changed.
    // This prevents duplicate renewal_history rows if the user saves the form twice
    // with the same numbers, or saves without touching the document fields.
    const quoteChanged   = dto.lastQuoteNumber   && dto.lastQuoteNumber.trim()   !== (existing.lastQuoteNumber   ?? '');
    const invoiceChanged = dto.lastInvoiceNumber && dto.lastInvoiceNumber.trim() !== (existing.lastInvoiceNumber ?? '');
    // Same number re-submitted → update existing history row's service dates
    const quoteSame   = !quoteChanged   && dto.lastQuoteNumber   && dto.lastQuoteNumber.trim()   === (existing.lastQuoteNumber   ?? '') && !!existing.lastQuoteNumber;
    const invoiceSame = !invoiceChanged && dto.lastInvoiceNumber && dto.lastInvoiceNumber.trim() === (existing.lastInvoiceNumber ?? '') && !!existing.lastInvoiceNumber;

    if (quoteChanged || invoiceChanged) {
      const internalOrgId = existing.organizationId;  // clientFor() expects our internal UUID
      const contactId = existing.zohoCustomerId;

      if (quoteChanged) {
        quoteData = await this.zoho.lookupEstimateByNumber(internalOrgId, dto.lastQuoteNumber!.trim(), contactId);
      }
      if (invoiceChanged) {
        invoiceData = await this.zoho.lookupInvoiceByNumber(internalOrgId, dto.lastInvoiceNumber!.trim(), contactId);
        // If the invoice was created from an estimate and no explicit quote was provided, auto-link it
        if (!quoteChanged && invoiceData.estimateId) {
          try {
            const estDetail = await this.zoho.getEstimateById(internalOrgId, invoiceData.estimateId);
            if (estDetail) quoteData = estDetail;
          } catch {
            // Non-critical — continue without auto-linking the estimate
          }
        }
      }
    }

    // Auto-compute lifecycle when endDate is updated without an explicit lifecycleStatus override
    let computedLifecycle: SubscriptionLifecycleStatus | undefined;
    if (dto.endDate && dto.lifecycleStatus === undefined) {
      const end   = new Date(dto.endDate);
      const now   = new Date();
      const in30  = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      if (end < now)       computedLifecycle = 'Expired';
      else if (end < in30) computedLifecycle = 'Expiring_Soon';
      else                 computedLifecycle = 'Active';
    }

    // --- Core fields + snapshot update ---
    const updated = await this.prisma.subscription.update({
      where: { id },
      data: {
        ...(dto.quantity          !== undefined && { quantity: dto.quantity }),
        ...(dto.subscriptionPrice !== undefined && { subscriptionPrice: dto.subscriptionPrice }),
        ...(dto.nextRenewalPrice  !== undefined && { nextRenewalPrice: dto.nextRenewalPrice }),
        ...(dto.costPrice         !== undefined && { costPrice: dto.costPrice }),
        ...(dto.billingCycle      !== undefined && { billingCycle: dto.billingCycle }),
        ...(dto.startDate         !== undefined && { startDate: new Date(dto.startDate) }),
        ...(dto.endDate           !== undefined && { endDate: new Date(dto.endDate) }),
        ...(dto.nextRenewalDate   !== undefined && { nextRenewalDate: new Date(dto.nextRenewalDate) }),
        ...(dto.autoRenew             !== undefined && { autoRenew: dto.autoRenew }),
        ...(dto.subscriptionCategory  !== undefined && { subscriptionCategory: dto.subscriptionCategory || null }),
        ...(dto.notes             !== undefined && { notes: dto.notes }),
        ...(dto.lifecycleStatus !== undefined
          ? { lifecycleStatus: dto.lifecycleStatus }
          : computedLifecycle !== undefined
            ? { lifecycleStatus: computedLifecycle }
            : {}),
        ...(dto.currency          !== undefined && { currency: dto.currency.toUpperCase() }),
        ...(dto.exchangeRate      !== undefined && { exchangeRate: dto.exchangeRate }),
        ...(dto.zohoItemId        !== undefined && { zohoItemId: dto.zohoItemId }),
        ...(dto.zohoItemName      !== undefined && { zohoItemName: dto.zohoItemName }),
        ...(quoteData && {
          lastQuoteId:     quoteData.estimateId,
          lastQuoteNumber: quoteData.estimateNumber,
          lastQuoteDate:   new Date(quoteData.date),
        }),
        ...(invoiceData && {
          lastInvoiceId:     invoiceData.invoiceId,
          lastInvoiceNumber: invoiceData.invoiceNumber,
          lastInvoiceDate:   new Date(invoiceData.date),
        }),
        updatedAt: new Date(),
      },
    });

    // --- Recalculate service dates when same document number is re-submitted ---
    // Lets the user re-save the Edit form with the same quote/invoice number to
    // fix previously wrong serviceStartDate / serviceEndDate in the history row.
    if (quoteSame || invoiceSame) {
      const effectiveEndDate = dto.endDate ? new Date(dto.endDate) : new Date(existing.endDate);
      const effectiveCycle   = (dto.billingCycle ?? existing.billingCycle) as BillingCycle;
      const renewStart = new Date(effectiveEndDate);
      renewStart.setDate(renewStart.getDate() + 1);
      const renewEnd = this.addBillingCycle(renewStart, effectiveCycle);

      const orClauses: Prisma.RenewalHistoryWhereInput[] = [];
      if (quoteSame)   orClauses.push({ quoteNumber:   dto.lastQuoteNumber!.trim() });
      if (invoiceSame) orClauses.push({ invoiceNumber: dto.lastInvoiceNumber!.trim() });

      await this.prisma.renewalHistory.updateMany({
        where: { subscriptionId: id, OR: orClauses },
        data:  { serviceStartDate: renewStart, serviceEndDate: renewEnd },
      });
      this.logger.log(
        `renewal_history dates re-synced for sub ${id}: ${renewStart.toISOString()} → ${renewEnd.toISOString()}`,
      );
    }

    // --- Upsert renewal_history entry when documents are linked ---
    // If a row with the same quoteId / invoiceId already exists for this subscription,
    // update it (fix service dates, status) instead of creating a duplicate.
    if (quoteData || invoiceData) {
      const renewalStatus: RenewalStatus = invoiceData ? RenewalStatus.Invoiced : RenewalStatus.Quoted;
      const qty = Number(existing.quantity);
      const price = Number(existing.nextRenewalPrice ?? existing.subscriptionPrice);
      // Prefer Zoho line-item dates passed from the mapping UI; fall back to calculated next period.
      const renewalStart = dto.serviceStartDate
        ? new Date(dto.serviceStartDate)
        : (() => { const d = new Date(existing.endDate); d.setDate(d.getDate() + 1); return d; })();
      const renewalEnd = dto.serviceEndDate
        ? new Date(dto.serviceEndDate)
        : (() => {
            return this.addBillingCycle(renewalStart, existing.billingCycle as BillingCycle);
          })();

      // Check for an existing row with the same Zoho document ID or number
      const orClauses: Prisma.RenewalHistoryWhereInput[] = [];
      if (quoteData) {
        orClauses.push({ subscriptionId: id, quoteId: quoteData.estimateId });
        orClauses.push({ subscriptionId: id, quoteNumber: quoteData.estimateNumber });
      }
      if (invoiceData) {
        orClauses.push({ subscriptionId: id, invoiceId: invoiceData.invoiceId });
        orClauses.push({ subscriptionId: id, invoiceNumber: invoiceData.invoiceNumber });
      }
      const existingRow = orClauses.length
        ? await this.prisma.renewalHistory.findFirst({ where: { OR: orClauses } })
        : null;

      const docData = {
        ...(quoteData && {
          quoteId:     quoteData.estimateId,
          quoteNumber: quoteData.estimateNumber,
          quoteDate:   new Date(quoteData.date),
        }),
        ...(invoiceData && {
          invoiceId:     invoiceData.invoiceId,
          invoiceNumber: invoiceData.invoiceNumber,
          invoiceDate:   new Date(invoiceData.date),
        }),
      };

      if (existingRow) {
        // Update the existing row — fix service dates and status
        await this.prisma.renewalHistory.update({
          where: { id: existingRow.id },
          data: {
            serviceStartDate: renewalStart,
            serviceEndDate:   renewalEnd,
            quantity:         qty,
            sellingPrice:     price,
            costPrice:        existing.costPrice ?? null,
            subtotalAmount:   qty * price,
            renewalStatus,
            ...docData,
          },
        });
        this.logger.log(
          `renewal_history updated (upsert) for sub ${id}: ${renewalStatus}` +
          (quoteData   ? ` quote=${quoteData.estimateNumber}`   : '') +
          (invoiceData ? ` invoice=${invoiceData.invoiceNumber}` : ''),
        );
      } else {
        await this.prisma.renewalHistory.create({
          data: {
            subscriptionId: id,
            organizationId: existing.organizationId,
            domainId:       existing.domainId,
            businessType:   BusinessType.Renewal,
            billingCycle:   existing.billingCycle,
            serviceStartDate: renewalStart,
            serviceEndDate:   renewalEnd,
            quantity:         qty,
            sellingPrice:     price,
            costPrice:        existing.costPrice ?? null,
            subtotalAmount:   qty * price,
            renewalStatus,
            ...docData,
          },
        });
        this.logger.log(
          `renewal_history created for sub ${id}: ${renewalStatus}` +
          (quoteData   ? ` quote=${quoteData.estimateNumber}`   : '') +
          (invoiceData ? ` invoice=${invoiceData.invoiceNumber}` : ''),
        );
      }
    }

    await this.auditLogs.logAction({
      entityType: 'subscription',
      entityId: id,
      action: 'update',
      changeSummary: `Subscription ${existing.subscriptionNumber} updated`,
      newValue: updated,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    return updated;
  }

  // ------------------------------------------------------------------
  // Sync invoice from estimate (quote invoiced in Zoho but webhook missed)
  // ------------------------------------------------------------------
  async syncInvoiceFromEstimate(subscriptionId: string): Promise<{ invoiceNumber: string; invoiceId: string } | null> {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: { lastQuoteId: true, lastInvoiceNumber: true, organizationId: true },
    });
    if (!sub?.lastQuoteId) return null;
    if (sub.lastInvoiceNumber) return null; // Already synced

    const inv = await this.zoho.findInvoiceByEstimateId(sub.organizationId, sub.lastQuoteId);
    if (!inv) return null;

    // Mirror the webhook handler: update renewalHistory + subscription
    await this.prisma.renewalHistory.updateMany({
      where: { subscriptionId, quoteId: sub.lastQuoteId, renewalStatus: 'Quoted' },
      data: { invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, invoiceDate: new Date(inv.date), renewalStatus: 'Invoiced' },
    });
    await this.prisma.subscription.update({
      where: { id: subscriptionId },
      data: { lastInvoiceId: inv.invoiceId, lastInvoiceNumber: inv.invoiceNumber, lastInvoiceDate: new Date(inv.date) },
    });

    return { invoiceNumber: inv.invoiceNumber, invoiceId: inv.invoiceId };
  }

  // ------------------------------------------------------------------
  // Expiry status sync (called by cron or on-demand)
  // ------------------------------------------------------------------
  async syncExpiryStatuses() {
    const now = new Date();
    const in30Days = new Date();
    in30Days.setDate(in30Days.getDate() + 30);

    // Re-activate Expiring_Soon subscriptions whose endDate is now beyond the 30-day window
    // (happens when a renewal updates endDate but the status was left stale as Expiring_Soon)
    const reactivatedFromExpiringSoon = await this.prisma.subscription.updateMany({
      where: {
        lifecycleStatus: 'Expiring_Soon',
        endDate: { gt: in30Days },
      },
      data: { lifecycleStatus: 'Active' },
    });

    // Mark Expiring_Soon (active, expires within 30 days)
    const expiringSoon = await this.prisma.subscription.updateMany({
      where: {
        lifecycleStatus: 'Active',
        endDate: { lte: in30Days, gte: now },
      },
      data: { lifecycleStatus: 'Expiring_Soon' },
    });

    // Mark Expired (end date passed)
    const expired = await this.prisma.subscription.updateMany({
      where: {
        lifecycleStatus: { in: ['Active', 'Expiring_Soon'] },
        endDate: { lt: now },
      },
      data: { lifecycleStatus: 'Expired' },
    });

    // Re-activate Expired subscriptions that have a paid/partial/overdue invoice for a still-current period
    const renewalRows = await this.prisma.renewalHistory.findMany({
      where: {
        serviceEndDate: { gt: now },
        zohoInvoiceStatus: { in: ['paid', 'partially_paid', 'overdue'] },
        subscription: { lifecycleStatus: 'Expired' },
      },
      select: { subscriptionId: true },
      distinct: ['subscriptionId'],
    });
    const reactivated = renewalRows.length > 0
      ? await this.prisma.subscription.updateMany({
          where: { id: { in: renewalRows.map(r => r.subscriptionId) }, lifecycleStatus: 'Expired' },
          data: { lifecycleStatus: 'Active' },
        })
      : { count: 0 };

    this.logger.log(`Expiry sync: ${expiringSoon.count} → ExpiringSoon, ${expired.count} → Expired, ${reactivated.count} re-activated (paid), ${reactivatedFromExpiringSoon.count} Expiring_Soon → Active`);
    return { expiringSoon: expiringSoon.count, expired: expired.count, reactivated: reactivated.count, reactivatedFromExpiringSoon: reactivatedFromExpiringSoon.count };
  }

  /**
   * Prefill renewal quote details from existing subscriptions.
   * Validates they belong to same customer and organization, and are in renewable status.
   */
  async prefillRenewalQuote(ids: string[]) {
    const subs = await this.prisma.subscription.findMany({
      where: { id: { in: ids } },
      include: { domain: true },
    });

    if (subs.length !== ids.length) {
      throw new NotFoundException('कुछ subscriptions नहीं मिलीं');
    }

    const first = subs[0];
    const orgId = first.organizationId;
    const custId = first.zohoCustomerId;
    const custName = first.zohoCustomerName;

    for (const sub of subs) {
      if (sub.organizationId !== orgId) {
        throw new BadRequestException('सभी subscriptions एक ही Organization की होनी चाहिए');
      }
      if (sub.zohoCustomerId !== custId) {
        throw new BadRequestException('सभी subscriptions एक ही Customer की होनी चाहिए');
      }
      if (!['Active', 'Expiring_Soon', 'Expired'].includes(sub.lifecycleStatus)) {
        throw new BadRequestException(
          `रिन्यूअल केवल Active, Expiring Soon या Expired सब्सक्रिप्शन्स के लिए ही संभव है। Sub ${sub.subscriptionNumber} का स्टेटस: ${sub.lifecycleStatus}`
        );
      }
    }

    const items = subs.map((sub, idx) => {
      const start = new Date(sub.endDate);
      start.setDate(start.getDate() + 1);
      const end = this.addBillingCycle(start, sub.billingCycle);

      return {
        id: Math.random().toString(36).slice(2),
        line_order: idx + 1,
        zoho_item_id: sub.zohoItemId,
        item_name: sub.zohoItemName || 'Subscription Renewal',
        item_description: `${sub.domain.domainName} (${sub.billingCycle})`,
        quantity: Number(sub.quantity),
        unit_price: Number(sub.nextRenewalPrice ?? sub.subscriptionPrice),
        cost_price: Number(sub.costPrice),
        discount_percent: 0,
        tax_rate: 18,
        is_subscription: true,
        billing_cycle: sub.billingCycle,
        primary_domain: sub.domain.domainName,
        service_period_start: start.toISOString().split('T')[0],
        service_period_end: end.toISOString().split('T')[0],
        renewed_subscription_id: sub.id,
      };
    });

    return {
      organizationId: orgId,
      zohoCustomerId: custId,
      zohoCustomerName: custName,
      items,
    };
  }

  // ------------------------------------------------------------------
  // Renewal Quote (Quote Type 3) — pushes Estimate to Zoho
  // ------------------------------------------------------------------
  async generateRenewalQuote(id: string, dto: RenewalQuoteDto) {
    const sub = await this.findOne(id);

    if (!['Active', 'Expiring_Soon', 'Expired'].includes(sub.lifecycleStatus)) {
      throw new BadRequestException(`Cannot generate renewal for status: ${sub.lifecycleStatus}`);
    }

    const newStartDate = new Date(sub.endDate);
    newStartDate.setDate(newStartDate.getDate() + 1);
    const newEndDate = this.addBillingCycle(newStartDate, sub.billingCycle);

    const price = dto.overridePrice
      ?? Number(sub.nextRenewalPrice ?? sub.subscriptionPrice);
    const qty = dto.overrideQuantity ?? Number(sub.quantity);

    // Push Estimate to Zoho
    let zohoEstimateId: string | null = null;
    let zohoEstimateNumber: string | null = null;
    let zohoWarning: string | null = null;

    try {
      const zohoClient = await this.zoho.clientFor(sub.organizationId);
      const estimatePayload = await this.buildEstimatePayload(sub, qty, price, newStartDate, newEndDate, 'Renewal');
      if (dto.addonItems?.length) {
        // Build line-item custom fields + description suffix once — same period/domain for all addons
        const startIso = newStartDate.toISOString().split('T')[0];
        const endIso   = newEndDate.toISOString().split('T')[0];
        const periodLabel = CYCLE_LABEL[sub.billingCycle] ?? sub.billingCycle;
        const periodValue = `${periodLabel} (${this.formatDateDMY(newStartDate)} to ${this.formatDateDMY(newEndDate)})`;
        const addonLineItemCf = await this.zoho.buildCustomFields(sub.organizationId, 'items', {
          domain_name: sub.domain.domainName,
          start_date:  startIso,
          end_date:    endIso,
        });
        const descSuffix = `Domain Name: ${sub.domain.domainName}\nSubscription Period: ${periodValue}`;

        for (const addon of dto.addonItems) {
          const cachedDesc = await this.getZohoItemDesc(sub.organizationId, addon.zohoItemId);
          const addonDesc  = cachedDesc ? `${cachedDesc}\n${descSuffix}` : descSuffix;
          estimatePayload.line_items.push({
            name: addon.itemName,
            quantity: addon.quantity,
            rate: addon.rate,
            description: addonDesc,
            ...(addonLineItemCf.length ? { item_custom_fields: addonLineItemCf } : {}),
          });
        }
      }
      const resp = await zohoClient.post<{ estimate: { estimate_id: string; estimate_number: string } }>(
        '/estimates', estimatePayload,
      );
      zohoEstimateId     = resp.estimate?.estimate_id ?? null;
      zohoEstimateNumber = resp.estimate?.estimate_number ?? null;
    } catch (err: any) {
      const zohoMsg = err?.response?.data?.message ?? err?.response?.data ?? err?.message ?? String(err);
      this.logger.error(`Zoho estimate creation failed for sub ${id}: ${JSON.stringify(zohoMsg)}`);
      zohoWarning = typeof zohoMsg === 'string' ? zohoMsg : JSON.stringify(zohoMsg);
      // Continue — DB renewal history is still recorded; zohoEstimateId/Number stay null
    }

    const today = new Date();
    const renewal = await this.prisma.renewalHistory.create({
      data: {
        subscriptionId:  id,
        organizationId:  sub.organizationId,
        domainId:        sub.domainId,
        businessType:    'Renewal',
        billingCycle:    sub.billingCycle,
        serviceStartDate: newStartDate,
        serviceEndDate:   newEndDate,
        quantity:         qty,
        sellingPrice:     price,
        subtotalAmount:   qty * price,
        renewalStatus:    'Quoted',
        quoteId:          zohoEstimateId,
        quoteNumber:      zohoEstimateNumber,
        quoteDate:        today,
      },
    });

    // Update subscription last_quote_*
    await this.prisma.subscription.update({
      where: { id },
      data: {
        processStatus:   'Renewal_Quoted',
        lastQuoteId:     zohoEstimateId,
        lastQuoteNumber: zohoEstimateNumber,
        lastQuoteDate:   today,
      },
    });

    this.logger.log(`Renewal quote generated for sub ${sub.subscriptionNumber}${zohoEstimateNumber ? ` → Zoho ${zohoEstimateNumber}` : ' (Zoho failed)' }`);
    return { renewal, zoho_estimate_id: zohoEstimateId, zoho_estimate_number: zohoEstimateNumber, zoho_warning: zohoWarning };
  }

  // ------------------------------------------------------------------
  // Pro-rata Quote (Quote Type 4)
  // ------------------------------------------------------------------
  async generateProrataQuote(id: string, dto: ProrataQuoteDto) {
    const sub = await this.findOne(id);

    if (sub.lifecycleStatus !== 'Active' && sub.lifecycleStatus !== 'Expiring_Soon') {
      throw new BadRequestException(`Pro-rata only allowed for Active/ExpiringSoon subscriptions`);
    }

    const effectiveDate = new Date(dto.effectiveDate);
    const endDate = new Date(sub.endDate);

    if (effectiveDate >= endDate) {
      throw new BadRequestException('Effective date must be before subscription end date');
    }

    const periodDays = Math.ceil((endDate.getTime() - effectiveDate.getTime()) / 86_400_000) + 1;
    const cycledays  = this.billingCycleDays(sub.billingCycle, effectiveDate);
    const dailyRate = Number(sub.subscriptionPrice) / cycledays;

    const roundingSetting = await this.prisma.appSettings.findUnique({
      where: { uq_app_settings_key: { category: 'subscription', settingKey: 'prorata_rounding' } },
    });
    const roundingRule = (roundingSetting?.settingValue as string | null) ?? 'up';
    const applyRounding = roundingRule === 'nearest' ? Math.round : roundingRule === 'down' ? Math.floor : Math.ceil;

    const perLicenseRate  = applyRounding(dailyRate * periodDays);
    const prorataSubtotal = perLicenseRate * dto.additionalLicenses;

    let zohoEstimateId: string | null = null;
    let zohoEstimateNumber: string | null = null;

    try {
      const zohoClient = await this.zoho.clientFor(sub.organizationId);
      const endDateStr       = endDate.toISOString().split('T')[0];
      const effectiveDateStr = effectiveDate.toISOString().split('T')[0];
      const costStr = String(Number(sub.costPrice));
      const quoteExpiry = new Date();
      quoteExpiry.setDate(quoteExpiry.getDate() + 3);
      const quoteExpiryStr = this.formatDate(quoteExpiry);
      const proRataLabel = await this.zoho.getBusinessTypeLabel(sub.organizationId, 'Pro-rata');
      const { options: billingOpts } = await this.zoho.getBillingOptions(sub.organizationId);
      const oneTimePeriodLabel = billingOpts.find(o => o.value === 'one_time')?.label ?? 'One-Time';
      const [estimateCf, lineItemCf, cachedItemRow] = await Promise.all([
        this.zoho.buildCustomFields(sub.organizationId, 'estimates', {
          domain_name:             sub.domain.domainName,
          business_type:           proRataLabel,
          billing_period:          oneTimePeriodLabel,
          service_expiry:          endDateStr,
          start_date:              effectiveDateStr,
          end_date:                endDateStr,
          quantity:                String(Number(sub.quantity) + dto.additionalLicenses),
          cost_price:              costStr,
          unit_price:              String(Number(sub.subscriptionPrice)),
          central_subscription_id: sub.id,
        }),
        this.zoho.buildCustomFields(sub.organizationId, 'items', {
          domain_name: sub.domain.domainName,
          start_date:  effectiveDateStr,
          end_date:    endDateStr,
          cost_price:  costStr,
        }),
        // Validate zohoItemId against our synced cache. Sending a stale/invalid item_id
        // (item renamed/deleted/re-created in Zoho) throws "Invalid value passed for
        // Product ID". If the item isn't in our cache we fall back to a name-only line.
        sub.zohoItemId
          ? this.prisma.zohoCache.findUnique({
              where: { uq_zoho_cache_entity: { organizationId: sub.organizationId, entityType: 'item', zohoId: sub.zohoItemId } },
              select: { zohoId: true },
            })
          : Promise.resolve(null),
      ]);
      const itemFoundInCache = !!cachedItemRow;
      const PRORATA_CURRENCY_PREFIX: Record<string, string> = {
        INR: 'Rs ', USD: '$', EUR: '€', GBP: '£', AED: 'AED ', SGD: 'S$', AUD: 'A$', CAD: 'C$',
      };
      const PRORATA_CYCLE_LABEL: Record<string, string> = {
        monthly: 'month', quarterly: 'quarter', half_yearly: '6 months',
        annual: 'year', biennial: '2 years', triennial: '3 years', one_time: 'one-time',
      };
      const currencyCode = (sub.currency ?? 'INR').toUpperCase();
      const currencyPrefix = PRORATA_CURRENCY_PREFIX[currencyCode] ?? `${currencyCode} `;
      const cycleLabel = PRORATA_CYCLE_LABEL[sub.billingCycle] ?? sub.billingCycle.replace(/_/g, ' ');
      const licenseWord = dto.additionalLicenses !== 1 ? 'licenses' : 'license';
      const prorataDescription = [
        `${dto.additionalLicenses} Additional ${licenseWord} on pro-rata basis.@${currencyPrefix}${Number(sub.subscriptionPrice).toLocaleString('en-IN')}/user/${cycleLabel}`,
        `Domain Name: ${sub.domain.domainName}`,
        `Subscription Period: ${periodDays} Days (${this.formatDateDMY(effectiveDate)} - ${this.formatDateDMY(endDate)})`,
      ].join('\n');

      const estimatePayload = {
        customer_id:      sub.zohoCustomerId,
        expiry_date:      quoteExpiryStr,
        reference_number: `${sub.domain.domainName} (Pro-rata)`,
        line_items: [{
          ...(itemFoundInCache ? { item_id: sub.zohoItemId } : {}),
          name:        sub.zohoItemName || 'Pro-rata Charge',
          description: prorataDescription,
          quantity:    dto.additionalLicenses,
          rate:        perLicenseRate,
          ...(lineItemCf.length ? { item_custom_fields: lineItemCf } : {}),
        }],
        custom_fields: estimateCf,
      };

      const resp = await zohoClient.post<{ estimate: { estimate_id: string; estimate_number: string } }>(
        '/estimates', estimatePayload,
      );
      zohoEstimateId     = resp.estimate?.estimate_id ?? null;
      zohoEstimateNumber = resp.estimate?.estimate_number ?? null;
    } catch (err) {
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message
        ?? (err instanceof Error ? err.message : String(err));
      this.logger.error(`Zoho pro-rata estimate failed for sub ${id}: ${msg}`);
      throw new BadRequestException(`Zoho estimate create नहीं हुई: ${msg}`);
    }

    const today = new Date();
    const history = await this.prisma.renewalHistory.create({
      data: {
        subscriptionId:   id,
        organizationId:   sub.organizationId,
        domainId:         sub.domainId,
        businessType:     'ProRata',
        serviceStartDate: effectiveDate,
        serviceEndDate:   endDate,
        quantity:         dto.additionalLicenses,
        sellingPrice:     dailyRate * periodDays,
        subtotalAmount:   prorataSubtotal,
        renewalStatus:    'Quoted',
        quoteId:          zohoEstimateId,
        quoteNumber:      zohoEstimateNumber,
        quoteDate:        today,
      },
    });

    this.logger.log(`Pro-rata quote for sub ${sub.subscriptionNumber}: ₹${prorataSubtotal} for ${dto.additionalLicenses} licenses × ${periodDays} days`);
    return {
      history,
      calculation: { periodDays, dailyRate, prorataSubtotal, additionalLicenses: dto.additionalLicenses },
      zoho_estimate_id: zohoEstimateId,
      zoho_estimate_number: zohoEstimateNumber,
    };
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  /** Map Zoho "Business Type?" label → our BusinessType enum. */
  private mapBusinessType(raw?: string): BusinessType {
    switch ((raw ?? '').trim().toLowerCase()) {
      case 'fresh':    return BusinessType.Fresh;
      case 'pro-rata':
      case 'prorata':  return BusinessType.ProRata;
      case 'renewal':
      case 'transfer': // Transfer ≈ renewal continuation (no Transfer in our enum)
      default:         return BusinessType.Renewal;
    }
  }

  private addBillingCycle(from: Date, cycle: BillingCycle): Date {
    const d = new Date(from);
    switch (cycle) {
      case BillingCycle.monthly:     d.setMonth(d.getMonth() + 1); break;
      case BillingCycle.quarterly:   d.setMonth(d.getMonth() + 3); break;
      case BillingCycle.half_yearly: d.setMonth(d.getMonth() + 6); break;
      case BillingCycle.annual:      d.setFullYear(d.getFullYear() + 1); break;
      case BillingCycle.biennial:    d.setFullYear(d.getFullYear() + 2); break;
      case BillingCycle.triennial:   d.setFullYear(d.getFullYear() + 3); break;
      default: d.setFullYear(d.getFullYear() + 1); // fallback annual
    }
    d.setDate(d.getDate() - 1); // end of last day of period
    return d;
  }

  private billingCycleDays(cycle: BillingCycle, from: Date): number {
    switch (cycle) {
      case BillingCycle.monthly:     return 30;
      case BillingCycle.quarterly:   return 90;
      case BillingCycle.half_yearly: return 182;
      case BillingCycle.annual:      return 365;
      case BillingCycle.biennial:    return 730;
      case BillingCycle.triennial:   return 1095;
      default: return 365;
    }
  }

  // ------------------------------------------------------------------
  // Start Subscription — Manual trigger (Estimate or Invoice)
  // ------------------------------------------------------------------
  async startSubscription(id: string, dto: StartSubscriptionDto) {
    const sub = await this.findOne(id);

    if (sub.lifecycleStatus !== 'Pending') {
      throw new BadRequestException(
        `Subscription can only be started from Pending status (current: ${sub.lifecycleStatus})`,
      );
    }

    const startDate = new Date(dto.startDate);
    const endDate   = new Date(dto.endDate);
    const qty       = Number(sub.quantity);
    const price     = Number(sub.nextRenewalPrice ?? sub.subscriptionPrice);

    let zohoDocId: string | null = null;
    let zohoDocNumber: string | null = null;

    try {
      const zohoClient = await this.zoho.clientFor(sub.organizationId);

      if (dto.zohoDocumentType === 'estimate') {
        const payload = await this.buildEstimatePayload(sub, qty, price, startDate, endDate, 'Fresh');
        const resp = await zohoClient.post<{ estimate: { estimate_id: string; estimate_number: string } }>(
          '/estimates', payload,
        );
        zohoDocId     = resp.estimate?.estimate_id ?? null;
        zohoDocNumber = resp.estimate?.estimate_number ?? null;
      } else {
        // Invoice
        const { options: billingOpts } = await this.zoho.getBillingOptions(sub.organizationId);
        const subsPeriodLabel = billingOpts.find((o) => o.value === String(sub.billingCycle))?.label ?? '';
        const invoiceCf = await this.zoho.buildCustomFields(sub.organizationId, 'invoices', {
          domain_name:    sub.domain.domainName,
          business_type:  await this.zoho.getBusinessTypeLabel(sub.organizationId, 'Fresh'),
          billing_period: subsPeriodLabel,
          service_expiry: endDate.toISOString().split('T')[0],
          start_date:     startDate.toISOString().split('T')[0],
          end_date:       endDate.toISOString().split('T')[0],
          quantity:       String(qty),
          cost_price:     String(Number(sub.costPrice)),
          unit_price:     String(price),
        });
        const payload = {
          customer_id: sub.zohoCustomerId,
          custom_fields: invoiceCf,
          line_items: [{
            item_id:     sub.zohoItemId,
            quantity:    qty,
            rate:        price,
            description: [
              `Domain Name: ${sub.domain.domainName}`,
              `Subscription Period: ${CYCLE_LABEL[sub.billingCycle] ?? sub.billingCycle} (${this.formatDateDMY(new Date(dto.startDate))} to ${this.formatDateDMY(new Date(dto.endDate))})`,
            ].join('\n'),
          }],
        };
        const resp = await zohoClient.post<{ invoice: { invoice_id: string; invoice_number: string } }>(
          '/invoices', payload,
        );
        zohoDocId     = resp.invoice?.invoice_id ?? null;
        zohoDocNumber = resp.invoice?.invoice_number ?? null;
      }
    } catch (err) {
      this.logger.warn(`Zoho ${dto.zohoDocumentType} creation failed for sub ${id}: ${String(err)}`);
    }

    const nextRenewalDate = this.addBillingCycle(endDate, sub.billingCycle as BillingCycle);
    nextRenewalDate.setDate(nextRenewalDate.getDate() + 1);

    const renewalStatus = dto.zohoDocumentType === 'estimate' ? 'Quoted' : 'Invoiced';
    const processStatus = dto.zohoDocumentType === 'estimate' ? 'Renewal_Quoted' : 'Renewal_Invoiced';

    // Create renewal history entry
    await this.prisma.renewalHistory.create({
      data: {
        subscriptionId:  id,
        organizationId:  sub.organizationId,
        domainId:        sub.domainId,
        businessType:    'Renewal',
        billingCycle:    sub.billingCycle as BillingCycle,
        serviceStartDate: startDate,
        serviceEndDate:   endDate,
        quantity:         qty,
        sellingPrice:     price,
        subtotalAmount:   qty * price,
        renewalStatus,
        ...(dto.zohoDocumentType === 'estimate'
          ? { quoteId: zohoDocId, quoteNumber: zohoDocNumber, quoteDate: new Date() }
          : { invoiceId: zohoDocId, invoiceNumber: zohoDocNumber, invoiceDate: new Date() }),
      },
    });

    // Activate subscription
    await this.prisma.subscription.update({
      where: { id },
      data: {
        lifecycleStatus:  'Active',
        processStatus,
        startDate,
        endDate,
        nextRenewalDate,
        ...(dto.zohoDocumentType === 'estimate'
          ? { lastQuoteId: zohoDocId, lastQuoteNumber: zohoDocNumber, lastQuoteDate: new Date() }
          : { lastInvoiceId: zohoDocId, lastInvoiceNumber: zohoDocNumber, lastInvoiceDate: new Date() }),
      },
    });

    this.logger.log(
      `Subscription ${sub.subscriptionNumber} started — ${dto.zohoDocumentType} ${zohoDocNumber ?? '(offline)'}`,
    );
    return {
      zoho_document_type:   dto.zohoDocumentType,
      zoho_document_id:     zohoDocId,
      zoho_document_number: zohoDocNumber,
      start_date:           dto.startDate,
      end_date:             dto.endDate,
    };
  }

  private async buildEstimatePayload(
    sub: Awaited<ReturnType<SubscriptionsService['findOne']>>,
    qty: number, price: number,
    startDate: Date, endDate: Date,
    businessConcept: 'Fresh' | 'Renewal' = 'Renewal',
  ) {
    const startIso = startDate.toISOString().split('T')[0];
    const endIso   = endDate.toISOString().split('T')[0];
    const costStr  = String(Number(sub.costPrice));

    const businessLabel = await this.zoho.getBusinessTypeLabel(sub.organizationId, businessConcept);
    const { options: billingOpts } = await this.zoho.getBillingOptions(sub.organizationId);
    const subsPeriodLabel = billingOpts.find((o) => o.value === String(sub.billingCycle))?.label ?? '';

    const [customFields, lineItemCf, cachedItemRow] = await Promise.all([
      this.zoho.buildCustomFields(sub.organizationId, 'estimates', {
        domain_name:             sub.domain.domainName,
        business_type:           businessLabel,
        billing_period:          subsPeriodLabel,
        service_expiry:          endIso,
        start_date:              startIso,
        end_date:                endIso,
        quantity:                String(qty),
        cost_price:              costStr,
        unit_price:              String(price),
        central_subscription_id: sub.id,
      }),
      this.zoho.buildCustomFields(sub.organizationId, 'items', {
        domain_name: sub.domain.domainName,
        start_date:  startIso,
        end_date:    endIso,
        cost_price:  costStr,
      }),
      // Validate zohoItemId against our synced cache. Sending a stale/invalid item_id
      // causes Zoho to throw "Invalid value passed for Product ID". If the item isn't
      // in our cache we fall back to a name-only free-form line item.
      sub.zohoItemId
        ? this.prisma.zohoCache.findUnique({
            where: { uq_zoho_cache_entity: { organizationId: sub.organizationId, entityType: 'item', zohoId: sub.zohoItemId } },
            select: { extra: true },
          })
        : Promise.resolve(null),
    ]);
    const itemFoundInCache = !!cachedItemRow;
    const zohoItemDesc = ((cachedItemRow?.extra as Record<string, unknown>)?.description as string) ?? '';

    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    const fallbackExpiry = new Date(todayMidnight);
    fallbackExpiry.setDate(todayMidnight.getDate() + 3);
    const quoteExpiry = startDate >= todayMidnight
      ? startDate.toISOString().split('T')[0]
      : fallbackExpiry.toISOString().split('T')[0];

    const periodValue = `${CYCLE_LABEL[sub.billingCycle] ?? sub.billingCycle} (${this.formatDateDMY(startDate)} to ${this.formatDateDMY(endDate)})`;
    let lineDesc: string;
    if (zohoItemDesc) {
      const { desc: filled, domainFilled, periodFilled } = this.fillZohoDescPlaceholders(
        zohoItemDesc, sub.domain.domainName, periodValue,
      );
      lineDesc = [
        filled,
        ...(!domainFilled ? [`Domain Name: ${sub.domain.domainName}`] : []),
        ...(!periodFilled ? [`Subscription Period: ${periodValue}`] : []),
      ].join('\n');
    } else {
      lineDesc = [`Domain Name: ${sub.domain.domainName}`, `Subscription Period: ${periodValue}`].join('\n');
    }

    return {
      customer_id:      sub.zohoCustomerId,
      expiry_date:      quoteExpiry,
      reference_number: `${sub.domain.domainName} (Renewal)`,
      line_items: [{
        ...(itemFoundInCache ? { item_id: sub.zohoItemId } : {}),
        name:     sub.zohoItemName || 'Subscription Renewal',
        quantity: qty,
        rate:     price,
        description: lineDesc,
        ...(lineItemCf.length ? { item_custom_fields: lineItemCf } : {}),
      }],
      custom_fields: customFields,
    };
  }

  // ------------------------------------------------------------------
  // Proforma Invoice (Zoho Estimate) — email via Zoho + status sync
  // ------------------------------------------------------------------

  /** Load a renewal_history row + its subscription (for org + Zoho customer). */
  private async findRenewalHistory(historyId: string) {
    const row = await this.prisma.renewalHistory.findUnique({
      where: { id: historyId },
      include: { subscription: true },
    });
    if (!row) throw new NotFoundException(`Renewal record ${historyId} not found`);
    if (!row.quoteId) throw new BadRequestException('Is record me koi Zoho estimate (proforma) nahi hai');
    return row;
  }

  /** Fetch Zoho's pre-filled email content for an estimate (subject, body, to/cc/bcc, templates list, contact suggestions). */
  async getEmailPreview(historyId: string, templateId?: string) {
    const row = await this.findRenewalHistory(historyId);
    const client = await this.zoho.clientFor(row.organizationId);

    // Fetch all contact emails for suggestions (primary + contact persons)
    const contactEmails: Array<{ name: string; email: string }> = [];
    try {
      const c = await client.get<{
        contact?: {
          email?: string;
          contact_name?: string;
          contact_persons?: Array<{ first_name?: string; last_name?: string; email?: string }>;
        };
      }>(`/contacts/${row.subscription.zohoCustomerId}`);
      const contact = c.contact;
      if (contact?.email) {
        contactEmails.push({ name: contact.contact_name ?? 'Primary', email: contact.email });
      }
      if (contact?.contact_persons) {
        for (const p of contact.contact_persons) {
          if (p.email && !contactEmails.find(e => e.email === p.email)) {
            contactEmails.push({
              name: [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Contact',
              email: p.email,
            });
          }
        }
      }
    } catch { /* non-fatal — suggestions unavailable */ }

    const url = templateId
      ? `/estimates/${row.quoteId}/email?email_template_id=${templateId}`
      : `/estimates/${row.quoteId}/email`;

    const resp = await client.get<{
      data?: {
        from_email?: string;
        to_mail_ids?: string[];
        cc_mail_ids?: string[];
        bcc_mail_ids?: string[];
        subject?: string;
        body?: string;
        emailtemplates?: Array<{ email_template_id: string; name: string; selected: boolean }>;
      };
    }>(url);

    const d = resp.data ?? {};

    // Pre-fill To from Zoho template OR fall back to contact's primary email
    const toMailIds = (d.to_mail_ids?.length)
      ? d.to_mail_ids
      : contactEmails.slice(0, 1).map(e => e.email);

    return {
      fromEmail:      d.from_email     ?? null,
      toMailIds,
      ccMailIds:      d.cc_mail_ids    ?? [],
      bccMailIds:     d.bcc_mail_ids   ?? [],
      subject:        d.subject        ?? '',
      body:           d.body           ?? '',
      emailTemplates: d.emailtemplates ?? [],
      contactEmails,
    };
  }

  /**
   * Sync serviceStartDate / serviceEndDate on a renewal_history row from the actual
   * Zoho document line-item dates (min startDate → max endDate across all line items).
   */
  async syncRenewalHistoryDates(historyId: string) {
    const row = await this.prisma.renewalHistory.findUnique({
      where: { id: historyId },
      select: { id: true, organizationId: true, invoiceId: true, quoteId: true },
    });
    if (!row) throw new NotFoundException(`Renewal history ${historyId} not found`);

    const docId = row.invoiceId ?? row.quoteId;
    if (!docId) throw new BadRequestException('No invoice or quote linked to this history row');

    const kind: 'invoice' | 'estimate' = row.invoiceId ? 'invoice' : 'estimate';
    const { lineItems } = await this.zoho.getZohoDocLineItems(row.organizationId, kind, docId);

    const withDates = lineItems.filter(li => li.startDate && li.endDate);
    if (withDates.length === 0) {
      throw new BadRequestException('No line items with dates found in the Zoho document');
    }

    const minStart = new Date(Math.min(...withDates.map(li => new Date(li.startDate).getTime())));
    const maxEnd   = new Date(Math.max(...withDates.map(li => new Date(li.endDate).getTime())));

    return this.prisma.renewalHistory.update({
      where: { id: historyId },
      data: { serviceStartDate: minStart, serviceEndDate: maxEnd },
    });
  }

  async deleteRenewalHistory(historyId: string) {
    const row = await this.prisma.renewalHistory.findUnique({
      where: { id: historyId },
      select: { id: true },
    });
    if (!row) throw new NotFoundException(`Renewal history ${historyId} not found`);
    await this.prisma.renewalHistory.delete({ where: { id: historyId } });
    return { deleted: true };
  }

  /**
   * Send the proforma (Zoho Estimate) to the customer — the email goes FROM Zoho Books
   * (Zoho's sender config) but is triggered from our app. Zoho also marks the estimate 'sent'.
   * Result status is synced back into renewal_history.
   */
  async sendProforma(
    historyId: string,
    override?: { toMailIds?: string[]; ccMailIds?: string[]; bccMailIds?: string[]; subject?: string; body?: string },
  ) {
    const row = await this.findRenewalHistory(historyId);
    const client = await this.zoho.clientFor(row.organizationId);

    const payload: Record<string, unknown> = {};
    if (override?.toMailIds?.length)  payload.to_mail_ids  = override.toMailIds;
    if (override?.ccMailIds?.length)  payload.cc_mail_ids  = override.ccMailIds;
    if (override?.bccMailIds?.length) payload.bcc_mail_ids = override.bccMailIds;
    if (override?.subject)            payload.subject      = override.subject;
    if (override?.body)               payload.body         = override.body;

    try {
      // POST /estimates/{id}/email — sends the mail via Zoho + sets estimate status = sent
      await client.post(`/estimates/${row.quoteId}/email`, payload);
    } catch (err) {
      const zohoBody = (err as { response?: { data?: { message?: string } } })?.response?.data;
      throw new BadRequestException(`Zoho email failed: ${zohoBody?.message ?? (err instanceof Error ? err.message : String(err))}`);
    }

    await this.prisma.renewalHistory.updateMany({
      where: { quoteId: row.quoteId },
      data: { zohoEstimateStatus: 'sent', sentAt: new Date() },
    });
    this.logger.log(`Proforma ${row.quoteNumber} emailed via Zoho (estimate ${row.quoteId})`);
    return { ok: true, zohoEstimateStatus: 'sent', sentTo: (override?.toMailIds ?? [])[0] ?? null };
  }

  /**
   * Convert the Quote/Estimate into an Invoice directly via Zoho Books API.
   * Copies all line items and customer details automatically based on estimate ID.
   */
  async convertToInvoice(historyId: string) {
    const row = await this.findRenewalHistory(historyId);
    if (!row.quoteId) throw new BadRequestException('No quote/estimate ID found');
    const client = await this.zoho.clientFor(row.organizationId);

    // 1. Convert Estimate to Invoice
    let zohoInvoiceId: string;
    let zohoInvoiceNumber: string | null = null;
    let zohoInvoiceDate: string | null = null;

    try {
      // Fetch the estimate to copy its customer and line items
      const estResp = await client.get<{ estimate: any }>(`/estimates/${row.quoteId}`);
      const est = estResp.estimate;
      if (!est) throw new Error('Estimate not found in Zoho');

      const payload = {
        customer_id: est.customer_id,
        invoiced_estimate_id: est.estimate_id,
        line_items: est.line_items.map((item: any) => ({
          item_id: item.item_id,
          name: item.name,
          description: item.description,
          rate: item.rate,
          quantity: item.quantity,
          discount: item.discount,
          discount_amount: item.discount_amount,
          tax_id: item.tax_id,
        })),
        notes: est.notes,
        terms: est.terms,
        // Omitted custom_fields to let Zoho natively copy only the supported fields
      };

      const resp = await client.post<{ invoice: { invoice_id: string; invoice_number: string; date?: string } }>(
        `/invoices?estimate_id=${row.quoteId}`,
        payload
      );
      if (!resp.invoice?.invoice_id) throw new Error('No invoice_id in response');
      zohoInvoiceId = resp.invoice.invoice_id;
      zohoInvoiceNumber = resp.invoice.invoice_number;
      zohoInvoiceDate = resp.invoice.date ?? null;
    } catch (err: any) {
      const msg = err.response?.data?.message || err.message || String(err);
      this.logger.error(`Failed to convert estimate to invoice: ${msg}`);
      throw new BadRequestException(`Zoho conversion failed: ${msg}`);
    }

    // 2. Mark the estimate as Accepted (to keep it clean)
    try {
      await client.post(`/estimates/${row.quoteId}/status/accepted`, {});
    } catch (e) {
      this.logger.warn(`Failed to mark estimate ${row.quoteId} as accepted, but conversion succeeded.`);
    }
    
    // 3. Update the local DB
    await this.prisma.renewalHistory.updateMany({
      where: { quoteId: row.quoteId },
      data: {
        invoiceId: zohoInvoiceId,
        invoiceNumber: zohoInvoiceNumber,
        zohoInvoiceStatus: 'draft',
        renewalStatus: 'Invoiced',
        zohoEstimateStatus: 'invoiced',
        invoiceDate: zohoInvoiceDate ? new Date(zohoInvoiceDate) : new Date(),
      },
    });

    // Sync lastInvoice* to every subscription linked via this quote (covers both
    // single-sub and multi-sub combined quotes). Idempotent with the webhook handler.
    const linkedHistoryRows = await this.prisma.renewalHistory.findMany({
      where: { quoteId: row.quoteId },
      select: { subscriptionId: true },
    });
    if (linkedHistoryRows.length > 0) {
      await this.prisma.subscription.updateMany({
        where: { id: { in: linkedHistoryRows.map(r => r.subscriptionId) } },
        data: {
          lastInvoiceId:     zohoInvoiceId,
          lastInvoiceNumber: zohoInvoiceNumber,
          lastInvoiceDate:   zohoInvoiceDate ? new Date(zohoInvoiceDate) : new Date(),
        },
      });
    }

    return {
      ok: true,
      invoiceId: zohoInvoiceId,
      invoiceNumber: zohoInvoiceNumber,
    };
  }


  /**
   * Pull the live status of the Zoho estimate AND (once converted) the resulting
   * Tax Invoice, syncing both into renewal_history so the history reflects Zoho Books.
   * Flow: estimate status → invoice link → invoice status (paid/unpaid/overdue) → payment.
   */
  async refreshProformaStatus(historyId: string) {
    const row = await this.findRenewalHistory(historyId);
    const client = await this.zoho.clientFor(row.organizationId);

    // 1. Estimate (proforma) status + any linked invoice reference
    const estResp = await client.get<{
      estimate?: { status?: string; invoice_id?: string; invoice_number?: string; invoices?: Array<{ invoice_id?: string; invoice_number?: string }> };
    }>(`/estimates/${row.quoteId}`);
    this.logger.log(`EST RESP for ${row.quoteId}: ${JSON.stringify(estResp.estimate)}`);
    const estimateStatus = estResp.estimate?.status ?? null;
    const firstInvoice = estResp.estimate?.invoices?.[0];
    let invoiceId = firstInvoice?.invoice_id || estResp.estimate?.invoice_id || row.invoiceId || null;
    let invoiceNumber = firstInvoice?.invoice_number || estResp.estimate?.invoice_number || row.invoiceNumber || null;

    if (!invoiceId && estimateStatus === 'invoiced') {
      try {
        const listResp = await client.get<{ invoices: Array<{ invoice_id: string; invoice_number: string }> }>(`/invoices?estimate_id=${row.quoteId}`);
        if (listResp.invoices && listResp.invoices.length > 0) {
          invoiceId = listResp.invoices[0].invoice_id;
          invoiceNumber = listResp.invoices[0].invoice_number;
        }
      } catch (err) {
        this.logger.warn(`Failed to find linked invoice for estimate ${row.quoteId}`, err);
      }
    }

    const data: Prisma.RenewalHistoryUpdateInput = { zohoEstimateStatus: estimateStatus };
    if (estimateStatus === 'invoiced' && row.renewalStatus === 'Quoted') {
      data.renewalStatus = 'Invoiced';
    }

    // 2. If an invoice exists, pull its live status + payment info
    let isPaidTransition = false;
    if (invoiceId) {
      data.invoiceId = invoiceId;
      if (invoiceNumber) data.invoiceNumber = invoiceNumber;
      try {
        const invResp = await client.get<{
          invoice?: {
            status?: string;
            date?: string;
            last_payment_date?: string;
            payments?: Array<{ payment_id?: string; date?: string }>;
          };
        }>(`/invoices/${invoiceId}`);
        const inv = invResp.invoice;
        if (inv) {
          data.zohoInvoiceStatus = inv.status ?? null;
          if (inv.date) data.invoiceDate = new Date(inv.date);
          const payment = inv.payments?.[0];
          if (payment?.payment_id) {
            data.paymentId = payment.payment_id;
            const payDate = payment.date ?? inv.last_payment_date;
            if (payDate) data.paymentDate = new Date(payDate);
          }
          if (inv.status === 'paid' || inv.status === 'partially_paid') {
            // Always attempt to update subscription dates on paid invoice,
            // not just on the first-time transition, so re-syncing a paid
            // invoice still fixes dates if they were missed earlier.
            isPaidTransition = true;
            data.renewalStatus = 'Paid';
          } else if (inv.status === 'overdue') {
            // Overdue invoice (including partially-paid & overdue) — activate the
            // subscription if the service period is still current or future.
            isPaidTransition = true;
            if (row.renewalStatus === 'Quoted') data.renewalStatus = 'Invoiced';
          } else if (inv.status === 'sent' && row.renewalStatus === 'Quoted') {
            data.renewalStatus = 'Invoiced';
          }
        }
      } catch (err) {
        this.logger.warn(`Invoice ${invoiceId} status sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await this.prisma.renewalHistory.updateMany({ where: { quoteId: row.quoteId }, data });

    // If paid, update the subscription dates.
    // De-duplicate by subscriptionId (take latest row per subscription) so that
    // stale duplicate history rows don't conflict with each other.
    // The specifically-synced row always takes precedence for its own subscription.
    if (isPaidTransition) {
      const allRows = await this.prisma.renewalHistory.findMany({
        where: { quoteId: row.quoteId },
        orderBy: { createdAt: 'desc' },
      });
      const latestBySubId = new Map<string, typeof allRows[0]>();
      for (const r of allRows) {
        if (!latestBySubId.has(r.subscriptionId)) {
          latestBySubId.set(r.subscriptionId, r);
        }
      }
      // The specifically-synced row always wins for its subscription
      latestBySubId.set(row.subscriptionId, row as typeof allRows[0]);

      for (const r of latestBySubId.values()) {
        const sub = await this.prisma.subscription.findUnique({
          where: { id: r.subscriptionId },
        });
        if (sub) {
          const updateData: Record<string, unknown> = {
            processStatus: 'None',
            lastInvoiceId: invoiceId,
          };

          // Never move the period backwards when an older paid renewal is re-synced.
          if (r.businessType === 'Renewal' && r.serviceStartDate && r.serviceEndDate && r.serviceEndDate > sub.endDate) {
            updateData.startDate       = r.serviceStartDate;
            updateData.endDate         = r.serviceEndDate;
            updateData.lifecycleStatus = 'Active';
            const nextRenewal = new Date(r.serviceEndDate);
            nextRenewal.setDate(nextRenewal.getDate() + 1);
            updateData.nextRenewalDate = nextRenewal;
            if (r.sellingPrice != null) updateData.subscriptionPrice = r.sellingPrice;
            if (r.quantity      != null) updateData.quantity           = r.quantity;
          } else if (r.businessType === 'ProRata' && r.quantity) {
            await applyProRataOnce(this.prisma, r);
          }

          await this.prisma.subscription.update({
            where: { id: r.subscriptionId },
            data: updateData,
          });

          await this.auditLogs.logAction({
            entityType: 'subscription',
            entityId: r.subscriptionId,
            action: 'update',
            changeSummary: `Invoice ${invoiceNumber || invoiceId || ''} paid via Zoho Books. Subscription dates and status updated.`,
            userEmailSnapshot: 'System',
          });
        }
      }
      this.logger.log(`Subscription updated on paid invoice for quote ${row.quoteId}`);
    }

    return {
      ok: true,
      zohoEstimateStatus: data.zohoEstimateStatus as string | null,
      zohoInvoiceStatus:  data.zohoInvoiceStatus as string | null,
      invoiceNumber:      data.invoiceNumber as string | null,
      renewalStatus:      data.renewalStatus as string,
    };
  }

  // ------------------------------------------------------------------
  // Auto-reconcile pending renewals (pull-based payment sync)
  // ------------------------------------------------------------------
  // A quoted/invoiced renewal only advances its subscription (dates, status,
  // quantity) when refreshProformaStatus() runs and sees the Zoho invoice turn
  // 'paid'. Zoho has no payment webhook, so these helpers pull that status — on
  // detail-page load (per subscription) and periodically from the scheduler
  // (all orgs). They cover renewals that aren't backed by a QuickQuote (e.g.
  // Direct-Renew / combined-renewal estimates), which the QuickQuote-driven
  // syncPendingInvoicesStatus cron never reaches.

  /** Replay refreshProformaStatus once per distinct Zoho estimate for every
   *  still-open renewal row matching `where`. Errors are logged, not thrown. */
  private async reconcilePendingRenewalRows(
    where: Prisma.RenewalHistoryWhereInput,
  ): Promise<{ checked: number; synced: number }> {
    const rows = await this.prisma.renewalHistory.findMany({
      where: {
        quoteId: { not: null },
        renewalStatus: { in: ['Quoted', 'Invoiced'] },
        ...where,
      },
      select: { id: true, quoteId: true },
      orderBy: { createdAt: 'desc' },
    });

    // refreshProformaStatus updates ALL rows sharing a quoteId in one pass,
    // so collapse to one representative historyId per estimate.
    const byQuote = new Map<string, string>();
    for (const r of rows) {
      if (r.quoteId && !byQuote.has(r.quoteId)) byQuote.set(r.quoteId, r.id);
    }

    let synced = 0;
    for (const historyId of byQuote.values()) {
      try {
        await this.refreshProformaStatus(historyId);
        synced++;
      } catch (err) {
        this.logger.warn(`Reconcile failed for renewal ${historyId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { checked: byQuote.size, synced };
  }

  /** Self-heal one subscription's open renewals — called on detail-page load. */
  async reconcileSubscriptionPending(subscriptionId: string) {
    return this.reconcilePendingRenewalRows({ subscriptionId });
  }

  /** Reconcile every open renewal across all orgs — called by the scheduler. */
  async reconcileAllPendingRenewals() {
    return this.reconcilePendingRenewalRows({});
  }

  // ------------------------------------------------------------------
  // Tax Invoice — resend via Zoho (once an estimate is converted)
  // ------------------------------------------------------------------

  /** Load a renewal_history row that has a linked Zoho invoice. */
  private async findRenewalHistoryWithInvoice(historyId: string) {
    const row = await this.prisma.renewalHistory.findUnique({
      where: { id: historyId },
      include: { subscription: true },
    });
    if (!row) throw new NotFoundException(`Renewal record ${historyId} not found`);
    if (!row.invoiceId) throw new BadRequestException('Is record me koi Zoho Tax Invoice nahi hai');
    return row;
  }

  /** Fetch Zoho's pre-filled email content for the Tax Invoice (subject/body/to/cc/bcc + templates). */
  async getInvoiceEmailPreview(historyId: string, templateId?: string) {
    const row = await this.findRenewalHistoryWithInvoice(historyId);
    const client = await this.zoho.clientFor(row.organizationId);

    const contactEmails: Array<{ name: string; email: string }> = [];
    try {
      const c = await client.get<{
        contact?: {
          email?: string;
          contact_name?: string;
          contact_persons?: Array<{ first_name?: string; last_name?: string; email?: string }>;
        };
      }>(`/contacts/${row.subscription.zohoCustomerId}`);
      const contact = c.contact;
      if (contact?.email) contactEmails.push({ name: contact.contact_name ?? 'Primary', email: contact.email });
      for (const p of contact?.contact_persons ?? []) {
        if (p.email && !contactEmails.find(e => e.email === p.email)) {
          contactEmails.push({
            name: [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Contact',
            email: p.email,
          });
        }
      }
    } catch { /* non-fatal */ }

    const url = templateId
      ? `/invoices/${row.invoiceId}/email?email_template_id=${templateId}`
      : `/invoices/${row.invoiceId}/email`;

    const resp = await client.get<{
      data?: {
        from_email?: string;
        to_mail_ids?: string[];
        cc_mail_ids?: string[];
        bcc_mail_ids?: string[];
        subject?: string;
        body?: string;
        emailtemplates?: Array<{ email_template_id: string; name: string; selected: boolean }>;
      };
    }>(url);

    const d = resp.data ?? {};
    const toMailIds = d.to_mail_ids?.length ? d.to_mail_ids : contactEmails.slice(0, 1).map(e => e.email);

    return {
      fromEmail:      d.from_email     ?? null,
      toMailIds,
      ccMailIds:      d.cc_mail_ids    ?? [],
      bccMailIds:     d.bcc_mail_ids   ?? [],
      subject:        d.subject        ?? '',
      body:           d.body           ?? '',
      emailTemplates: d.emailtemplates ?? [],
      contactEmails,
    };
  }

  /** (Re)send the Tax Invoice to the customer via Zoho Books. */
  async sendInvoice(
    historyId: string,
    override?: { toMailIds?: string[]; ccMailIds?: string[]; bccMailIds?: string[]; subject?: string; body?: string },
  ) {
    const row = await this.findRenewalHistoryWithInvoice(historyId);
    const client = await this.zoho.clientFor(row.organizationId);

    const payload: Record<string, unknown> = {};
    if (override?.toMailIds?.length)  payload.to_mail_ids  = override.toMailIds;
    if (override?.ccMailIds?.length)  payload.cc_mail_ids  = override.ccMailIds;
    if (override?.bccMailIds?.length) payload.bcc_mail_ids = override.bccMailIds;
    if (override?.subject)            payload.subject      = override.subject;
    if (override?.body)               payload.body         = override.body;

    try {
      await client.post(`/invoices/${row.invoiceId}/email`, payload);
    } catch (err) {
      const zohoBody = (err as { response?: { data?: { message?: string } } })?.response?.data;
      throw new BadRequestException(`Zoho invoice email failed: ${zohoBody?.message ?? (err instanceof Error ? err.message : String(err))}`);
    }

    await this.prisma.renewalHistory.updateMany({
      where: { invoiceId: row.invoiceId },
      data: { zohoInvoiceStatus: 'sent', sentAt: new Date() },
    });

    this.logger.log(`Tax Invoice ${row.invoiceNumber} emailed via Zoho (invoice ${row.invoiceId})`);
    return { ok: true, sentTo: (override?.toMailIds ?? [])[0] ?? null };
  }

  // ------------------------------------------------------------------
  // Dedicated Billing History
  // ------------------------------------------------------------------
  async getBillingHistory(params: {
    page?: number;
    limit?: number;
    search?: string;
    type?: string;
    cycle?: string;
    quoteStatus?: string;
    invoiceStatus?: string;
    excludePaid?: boolean;
    dateFrom?: string;
    dateTo?: string;
  }) {
    const { page = 1, limit = 20, search, type, cycle, quoteStatus, invoiceStatus, excludePaid = false, dateFrom, dateTo } = params;
    const offset = (page - 1) * limit;
    
    // We use raw SQL to deduplicate by quote_id/id and calculate total
    const searchFilter = search ? `%${search}%` : null;
    
    // Subquery retrieves the distinct latest row per quote.
    const sql = `
      SELECT * FROM (
        SELECT DISTINCT ON (COALESCE(rh.bulk_renewal_batch_id::text, rh.invoice_id, rh.quote_id, rh.id::text))
          rh.id as "historyId",
          rh.created_at as "createdAt",
          rh.business_type as "businessType",
          rh.billing_cycle as "billingCycle",
          rh.renewal_status as "renewalStatus",
          rh.zoho_estimate_status as "zohoEstimateStatus",
          rh.zoho_invoice_status as "zohoInvoiceStatus",
          rh.quote_id as "quoteId",
          COALESCE(rh.quote_number, qq.quote_number) as "quoteNumber",
          rh.invoice_id as "invoiceId",
          rh.invoice_number as "invoiceNumber",
          SUM(rh.subtotal_amount) OVER (PARTITION BY COALESCE(rh.bulk_renewal_batch_id::text, rh.invoice_id, rh.quote_id, rh.id::text)) as "groupedTotalAmount",
          COUNT(*) OVER (PARTITION BY COALESCE(rh.bulk_renewal_batch_id::text, rh.invoice_id, rh.quote_id, rh.id::text)) as "groupedDomainCount",
          rh.subtotal_amount as "subtotalAmount",
          rh.currency,
          sub.zoho_customer_name as "zohoCustomerName",
          sub.zoho_customer_id as "zohoCustomerId",
          sub.zoho_item_name as "zohoItemName",
          d.domain_name as "domainName",
          org.id as "organizationId",
          org.name as "orgName",
          org.zoho_org_id as "zohoOrgId",
          org.data_center as "dataCenter",
          rb.id as "batchId",
          rb.domain_count as "batchDomainCount",
          rb.total_amount as "batchTotalAmount",
          rh.service_start_date as "serviceStartDate",
          rh.service_end_date as "serviceEndDate",
          rh.quantity,
          rh.selling_price as "sellingPrice",
          sub.start_date as "subStartDate",
          sub.end_date as "subEndDate",
          sub.subscription_price as "subPrice",
          sub.quantity as "subQty"
        FROM renewal_history rh
        INNER JOIN subscriptions sub ON rh.subscription_id = sub.id
        INNER JOIN organizations org ON rh.organization_id = org.id
        INNER JOIN domains d ON rh.domain_id = d.id
        LEFT JOIN renewal_batches rb ON rh.bulk_renewal_batch_id = rb.id
        LEFT JOIN quick_quotes qq ON sub.origin_quick_quote_id = qq.id
        WHERE
          ($1::text IS NULL OR 
           sub.zoho_customer_name ILIKE $1 OR 
           COALESCE(rh.quote_number, qq.quote_number) ILIKE $1 OR 
           rh.invoice_number ILIKE $1 OR
           sub.zoho_item_name ILIKE $1)
          AND ($4::text IS NULL OR rh.business_type::text ILIKE $4)
          AND ($5::text IS NULL OR rh.billing_cycle::text ILIKE $5)
          AND ($6::text IS NULL OR (COALESCE(rh.zoho_estimate_status, rh.renewal_status::text) ILIKE $6))
          AND ($7::text IS NULL OR rh.zoho_invoice_status ILIKE $7)
          AND (NOT $8::boolean OR $7::text IS NOT NULL OR rh.zoho_invoice_status IS NULL OR (rh.zoho_invoice_status NOT ILIKE 'paid' AND rh.zoho_invoice_status NOT ILIKE 'partially_paid'))
          AND ($9::date IS NULL OR rh.created_at::date >= $9::date)
          AND ($10::date IS NULL OR rh.created_at::date <= $10::date)
        ORDER BY COALESCE(rh.bulk_renewal_batch_id::text, rh.invoice_id, rh.quote_id, rh.id::text), rh.created_at DESC
      ) as distinct_history
      ORDER BY "createdAt" DESC
      LIMIT $2 OFFSET $3;
    `;

    const countSql = `
      SELECT COUNT(DISTINCT COALESCE(rh.bulk_renewal_batch_id::text, rh.invoice_id, rh.quote_id, rh.id::text))::int as total
      FROM renewal_history rh
      INNER JOIN subscriptions sub ON rh.subscription_id = sub.id
      LEFT JOIN quick_quotes qq ON sub.origin_quick_quote_id = qq.id
      WHERE
        ($1::text IS NULL OR 
         sub.zoho_customer_name ILIKE $1 OR 
         COALESCE(rh.quote_number, qq.quote_number) ILIKE $1 OR 
         rh.invoice_number ILIKE $1 OR
         sub.zoho_item_name ILIKE $1)
        AND ($2::text IS NULL OR rh.business_type::text ILIKE $2)
        AND ($3::text IS NULL OR rh.billing_cycle::text ILIKE $3)
        AND ($4::text IS NULL OR (COALESCE(rh.zoho_estimate_status, rh.renewal_status::text) ILIKE $4))
        AND ($5::text IS NULL OR rh.zoho_invoice_status ILIKE $5)
        AND (NOT $6::boolean OR $5::text IS NOT NULL OR rh.zoho_invoice_status IS NULL OR (rh.zoho_invoice_status NOT ILIKE 'paid' AND rh.zoho_invoice_status NOT ILIKE 'partially_paid'))
        AND ($7::date IS NULL OR rh.created_at::date >= $7::date)
        AND ($8::date IS NULL OR rh.created_at::date <= $8::date)
    `;

    const queryArgs = [searchFilter, limit, offset, type || null, cycle || null, quoteStatus || null, invoiceStatus || null, excludePaid, dateFrom || null, dateTo || null];
    const rows = await this.prisma.$queryRawUnsafe<any[]>(sql, ...queryArgs);
    const countArgs = [searchFilter, type || null, cycle || null, quoteStatus || null, invoiceStatus || null, excludePaid, dateFrom || null, dateTo || null];
    const countResult = await this.prisma.$queryRawUnsafe<{ total: number }[]>(countSql, ...countArgs);
    const total = countResult[0]?.total ?? 0;

    const toDateStr = (d: unknown): string =>
      d ? new Date(d as string).toISOString().slice(0, 10) : '';

    const computeSyncStatus = (r: any, domainCount: number): 'synced' | 'mismatch' | 'unknown' => {
      if (domainCount > 1) return 'unknown';          // bulk: modal is authoritative
      if (r.businessType === 'ProRata') return 'unknown'; // additive qty can't be simply compared
      if (!r.serviceStartDate || !r.subStartDate) return 'unknown';

      const dateOk  = toDateStr(r.serviceStartDate) === toDateStr(r.subStartDate)
                   && toDateStr(r.serviceEndDate)   === toDateStr(r.subEndDate);
      const priceOk = Math.abs(Number(r.sellingPrice) - Number(r.subPrice)) < 0.01;
      const qtyOk   = Math.abs(Number(r.quantity)     - Number(r.subQty))   < 0.01;

      return (dateOk && priceOk && qtyOk) ? 'synced' : 'mismatch';
    };

    return {
      items: rows.map(r => {
        const domainCount = r.batchId ? Number(r.batchDomainCount) : Number(r.groupedDomainCount);
        return {
          id: r.historyId,
          createdAt: r.createdAt,
          businessType: r.businessType,
          billingCycle: r.billingCycle,
          renewalStatus: r.renewalStatus,
          zohoEstimateStatus: r.zohoEstimateStatus,
          zohoInvoiceStatus: r.zohoInvoiceStatus,
          quoteId: r.quoteId,
          quoteNumber: r.quoteNumber,
          invoiceId: r.invoiceId,
          invoiceNumber: r.invoiceNumber,
          amount: r.batchId ? Number(r.batchTotalAmount) : Number(r.groupedTotalAmount),
          currency: r.currency,
          zohoCustomerName: r.zohoCustomerName,
          zohoCustomerId: r.zohoCustomerId,
          zohoItemName: r.zohoItemName,
          domainCount,
          domainName: r.batchId ? null : r.domainName,
          serviceStartDate: r.serviceStartDate ? new Date(r.serviceStartDate).toISOString() : null,
          serviceEndDate: r.serviceEndDate ? new Date(r.serviceEndDate).toISOString() : null,
          quantity: r.quantity != null ? String(r.quantity) : null,
          sellingPrice: r.sellingPrice != null ? String(r.sellingPrice) : null,
          syncStatus: computeSyncStatus(r, domainCount),
          organization: {
            id: r.organizationId,
            name: r.orgName,
            zohoOrgId: r.zohoOrgId,
            dataCenter: r.dataCenter,
          },
        };
      }),
      total,
      page,
      limit,
    };
  }

  async getBillingHistoryActivity(historyId: string) {
    const history = await this.prisma.renewalHistory.findUnique({
      where: { id: historyId },
      select: { quoteId: true, invoiceId: true, organizationId: true }
    });
    if (!history) throw new NotFoundException('History record not found');

    const client = await this.zoho.clientFor(history.organizationId);

    let quoteComments = [];
    let invoiceComments = [];

    if (history.quoteId) {
      try {
        const resp = await client.get<{ comments: any[] }>(`/estimates/${history.quoteId}/comments`);
        quoteComments = resp?.comments ?? [];
      } catch (err) {
        this.logger.warn(`Failed to fetch quote comments for ${history.quoteId}`, err);
      }
    }

    if (history.invoiceId) {
      try {
        const resp = await client.get<{ comments: any[] }>(`/invoices/${history.invoiceId}/comments`);
        invoiceComments = resp?.comments ?? [];
      } catch (err) {
        this.logger.warn(`Failed to fetch invoice comments for ${history.invoiceId}`, err);
      }
    }

    return { quoteComments, invoiceComments };
  }

  // ------------------------------------------------------------------
  // Renewal Batches History
  // ------------------------------------------------------------------
  async listRenewalBatches(params: { page?: number; limit?: number; search?: string; ids?: string[] }) {
    const { page = 1, limit = 20, search, ids } = params;
    const skip = (page - 1) * limit;

    const where: Prisma.RenewalBatchWhereInput = {};
    // When navigating from "Generate Bulk Quotes", the UI passes the just-created batch ids
    // so the review screen shows only this run's batches.
    if (ids?.length) where.id = { in: ids };
    if (search) {
      where.OR = [
        { zohoCustomerName:    { contains: search, mode: 'insensitive' } },
        { zohoItemName:        { contains: search, mode: 'insensitive' } },
        { zohoEstimateNumber:  { contains: search, mode: 'insensitive' } },
        // Find the batch a specific domain belongs to — matches any domain in the batch.
        { renewalHistories: { some: { domain: { domainName: { contains: search, mode: 'insensitive' } } } } },
      ];
    }

    const [batches, total] = await Promise.all([
      this.prisma.renewalBatch.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          // Org zohoOrgId + dataCenter power the Zoho Books deep link on the review screen.
          organization: { select: { zohoOrgId: true, dataCenter: true } },
          renewalHistories: {
            select: {
              subscriptionId: true,
              domain: { select: { domainName: true } },
              // All rows in a batch share the one estimate, so a representative row's
              // status describes the whole batch (see deriveBatchStatus).
              zohoEstimateStatus: true,
              zohoInvoiceStatus: true,
              renewalStatus: true,
            },
          },
        },
      }),
      this.prisma.renewalBatch.count({ where }),
    ]);

    const term = search?.trim().toLowerCase() ?? '';
    return {
      batches: batches.map(b => {
        const rep = b.renewalHistories[0];
        return {
          ...b,
          subscriptionIds: b.renewalHistories.map(rh => rh.subscriptionId),
          // Live-ish status for the batch review screen (persisted by send/refresh).
          zohoEstimateStatus: rep?.zohoEstimateStatus ?? null,
          zohoInvoiceStatus:  rep?.zohoInvoiceStatus ?? null,
          status: this.deriveBatchStatus(rep?.zohoEstimateStatus, rep?.zohoInvoiceStatus),
          // When searching, surface which domain(s) in this batch matched — a batch can
          // hold 100+ domains, so the row needs to show why it was returned.
          matchedDomains: term
            ? Array.from(
                new Set(
                  b.renewalHistories
                    .map(rh => rh.domain?.domainName)
                    .filter((d): d is string => !!d && d.toLowerCase().includes(term)),
                ),
              )
            : [],
        };
      }),
      total,
      page,
      limit,
    };
  }

  /** Normalize a batch's estimate + invoice status into one label for the review screen. */
  private deriveBatchStatus(estimateStatus?: string | null, invoiceStatus?: string | null): string {
    const inv = (invoiceStatus ?? '').toLowerCase();
    const est = (estimateStatus ?? '').toLowerCase();
    if (inv === 'paid') return 'Paid';
    if (inv) return 'Invoiced';                 // sent / overdue / partially_paid
    if (est) return est;                        // draft / sent / accepted / declined / invoiced / expired
    return 'draft';
  }

  // ------------------------------------------------------------------
  // Batch-level proforma actions (one estimate → many history rows)
  // ------------------------------------------------------------------

  /** Load a renewal batch with its history rows (all rows share the one estimate). */
  private async findBatchWithHistory(batchId: string) {
    const batch = await this.prisma.renewalBatch.findUnique({
      where: { id: batchId },
      include: { renewalHistories: { include: { subscription: true } } },
    });
    if (!batch) throw new NotFoundException(`Renewal batch ${batchId} not found`);
    if (!batch.zohoEstimateId) throw new BadRequestException('Is batch me koi Zoho estimate nahi hai');
    return batch;
  }

  /** Zoho email content for a batch's estimate — reuses the per-history preview via a representative row. */
  async getBatchEmailPreview(batchId: string, templateId?: string) {
    const batch = await this.findBatchWithHistory(batchId);
    const rep = batch.renewalHistories.find(h => h.quoteId);
    if (!rep) throw new BadRequestException('Batch me koi quote-linked history row nahi hai');
    return this.getEmailPreview(rep.id, templateId);
  }

  /**
   * Send the batch's ONE estimate to the customer via Zoho, then mark every history row
   * in the batch as sent. `override` carries compose-modal values; omit it for a plain
   * bulk-send with Zoho's default template.
   */
  async sendBatch(
    batchId: string,
    override?: { toMailIds?: string[]; ccMailIds?: string[]; bccMailIds?: string[]; subject?: string; body?: string },
  ) {
    const batch = await this.findBatchWithHistory(batchId);
    const client = await this.zoho.clientFor(batch.organizationId);

    const payload: Record<string, unknown> = {};
    if (override?.toMailIds?.length)  payload.to_mail_ids  = override.toMailIds;
    if (override?.ccMailIds?.length)  payload.cc_mail_ids  = override.ccMailIds;
    if (override?.bccMailIds?.length) payload.bcc_mail_ids = override.bccMailIds;
    if (override?.subject)            payload.subject      = override.subject;
    if (override?.body)               payload.body         = override.body;

    try {
      await client.post(`/estimates/${batch.zohoEstimateId}/email`, payload);
    } catch (err) {
      const zohoBody = (err as { response?: { data?: { message?: string } } })?.response?.data;
      throw new BadRequestException(`Zoho email failed: ${zohoBody?.message ?? (err instanceof Error ? err.message : String(err))}`);
    }

    await this.prisma.renewalHistory.updateMany({
      where: { bulkRenewalBatchId: batchId },
      data: { zohoEstimateStatus: 'sent', sentAt: new Date() },
    });
    this.logger.log(`Batch ${batch.zohoEstimateNumber} emailed via Zoho (estimate ${batch.zohoEstimateId})`);
    return { ok: true, zohoEstimateStatus: 'sent', sentTo: (override?.toMailIds ?? [])[0] ?? null };
  }

  /**
   * Pull the batch estimate's live status (+ linked invoice / payment) from Zoho ONCE and
   * persist it to every history row in the batch. Mirrors refreshProformaStatus but batch-wide.
   */
  async refreshBatch(batchId: string) {
    const batch = await this.findBatchWithHistory(batchId);
    const client = await this.zoho.clientFor(batch.organizationId);

    const estResp = await client.get<{
      estimate?: { status?: string; invoice_id?: string; invoice_number?: string; invoices?: Array<{ invoice_id?: string; invoice_number?: string }> };
    }>(`/estimates/${batch.zohoEstimateId}`);
    const estimateStatus = estResp.estimate?.status ?? null;
    const firstInvoice = estResp.estimate?.invoices?.[0];
    let invoiceId = firstInvoice?.invoice_id || estResp.estimate?.invoice_id || null;
    let invoiceNumber = firstInvoice?.invoice_number || estResp.estimate?.invoice_number || null;

    if (!invoiceId && estimateStatus === 'invoiced') {
      try {
        const listResp = await client.get<{ invoices: Array<{ invoice_id: string; invoice_number: string }> }>(`/invoices?estimate_id=${batch.zohoEstimateId}`);
        if (listResp.invoices && listResp.invoices.length > 0) {
          invoiceId = listResp.invoices[0].invoice_id;
          invoiceNumber = listResp.invoices[0].invoice_number;
        }
      } catch (err) {
        this.logger.warn(`Failed to find linked invoice for estimate ${batch.zohoEstimateId}`, err);
      }
    }

    const data: Prisma.RenewalHistoryUpdateManyMutationInput = { zohoEstimateStatus: estimateStatus };
    let renewalStatus: 'Invoiced' | 'Paid' | null = estimateStatus === 'invoiced' ? 'Invoiced' : null;
    let zohoInvoiceStatus: string | null = null;

    if (invoiceId) {
      data.invoiceId = invoiceId;
      if (invoiceNumber) data.invoiceNumber = invoiceNumber;
      try {
        const invResp = await client.get<{
          invoice?: {
            status?: string;
            date?: string;
            last_payment_date?: string;
            payments?: Array<{ payment_id?: string; date?: string }>;
          };
        }>(`/invoices/${invoiceId}`);
        const inv = invResp.invoice;
        if (inv) {
          zohoInvoiceStatus = inv.status ?? null;
          data.zohoInvoiceStatus = zohoInvoiceStatus;
          if (inv.date) data.invoiceDate = new Date(inv.date);
          const payment = inv.payments?.[0];
          if (payment?.payment_id) {
            data.paymentId = payment.payment_id;
            const payDate = payment.date ?? inv.last_payment_date;
            if (payDate) data.paymentDate = new Date(payDate);
          }
          if (inv.status === 'paid' || inv.status === 'partially_paid') renewalStatus = 'Paid';
          else if (['sent', 'overdue'].includes(inv.status ?? '')) renewalStatus = renewalStatus ?? 'Invoiced';
        }
      } catch (err) {
        this.logger.warn(`Batch ${batchId} invoice ${invoiceId} status sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (renewalStatus) data.renewalStatus = renewalStatus;

    // Find all rows in this batch that are not yet marked Paid in local DB
    const historyRows = await this.prisma.renewalHistory.findMany({
      where: { bulkRenewalBatchId: batchId, renewalStatus: { not: 'Paid' } },
    });

    await this.prisma.renewalHistory.updateMany({ where: { bulkRenewalBatchId: batchId }, data });

    // If transitioned to Paid, extend all the subscriptions in the batch!
    if (renewalStatus === 'Paid' && historyRows.length > 0) {
      for (const historyRow of historyRows) {
        const sub = await this.prisma.subscription.findUnique({
          where: { id: historyRow.subscriptionId },
        });
        if (!sub) continue;

        const updateData: Record<string, unknown> = {
          processStatus: 'None',
          lastInvoiceId: invoiceId,
        };

        if (historyRow.businessType === 'Renewal' &&
            historyRow.serviceStartDate && historyRow.serviceEndDate &&
            historyRow.serviceEndDate > sub.endDate) {
          updateData.startDate       = historyRow.serviceStartDate;
          updateData.endDate         = historyRow.serviceEndDate;
          updateData.lifecycleStatus = 'Active';
          const nextRenewal = new Date(historyRow.serviceEndDate);
          nextRenewal.setDate(nextRenewal.getDate() + 1);
          updateData.nextRenewalDate = nextRenewal;
        } else if (historyRow.businessType === 'ProRata' && historyRow.quantity) {
          await applyProRataOnce(this.prisma, historyRow);
        }

        await this.prisma.subscription.update({
          where: { id: historyRow.subscriptionId },
          data: updateData,
        });

        await this.auditLogs.logAction({
          entityType: 'subscription',
          entityId: historyRow.subscriptionId,
          action: 'update',
          changeSummary: `Invoice ${invoiceNumber || invoiceId || ''} was paid via Zoho Books. Auto-renewed dates and activated subscription.`,
          userEmailSnapshot: 'System',
        });

        this.logger.log(`Subscription ${sub.subscriptionNumber} dates/status updated via bulk refresh (paid transition)`);
      }
    }

    return {
      ok: true,
      zohoEstimateStatus: estimateStatus,
      zohoInvoiceStatus,
      invoiceNumber,
      renewalStatus,
      status: this.deriveBatchStatus(estimateStatus, zohoInvoiceStatus),
    };
  }

  async bulkTransferCustomer(
    dto: { subscriptionIds: string[]; zohoCustomerId: string; zohoCustomerName: string },
    user: AuthUser,
  ) {
    const { subscriptionIds, zohoCustomerId, zohoCustomerName } = dto;
    if (!subscriptionIds.length) throw new BadRequestException('No subscriptions selected');

    // Fetch subscriptions with their current domain info
    const subscriptions = await this.prisma.subscription.findMany({
      where: { id: { in: subscriptionIds } },
      include: { domain: true },
    });

    // For each unique source domain, find or create the equivalent domain record
    // under the target customer so the same mapped domain name can exist per-customer.
    const domainMapping = new Map<string, string>(); // source domainId → target domainId

    for (const sub of subscriptions) {
      if (domainMapping.has(sub.domainId)) continue;

      const { domainName, organizationId, status, notes } = sub.domain;

      let targetDomain = await this.prisma.domain.findFirst({
        where: { domainName, organizationId, zohoCustomerId },
      });

      if (!targetDomain) {
        targetDomain = await this.prisma.domain.create({
          data: { domainName, organizationId, zohoCustomerId, zohoCustomerName, status, notes: notes ?? undefined },
        });
        this.logger.log(`Transfer: created domain "${domainName}" for customer ${zohoCustomerId}`);
      }

      domainMapping.set(sub.domainId, targetDomain.id);
    }

    // Update each subscription: new customer + re-mapped domainId
    let count = 0;
    for (const sub of subscriptions) {
      const newDomainId = domainMapping.get(sub.domainId) ?? sub.domainId;
      const domainChanged = newDomainId !== sub.domainId;

      await this.prisma.subscription.update({
        where: { id: sub.id },
        data: { zohoCustomerId, zohoCustomerName, domainId: newDomainId },
      });

      await this.auditLogs.logAction({
        entityType: 'subscription',
        entityId: sub.id,
        action: 'update',
        changeSummary: `Customer transferred to "${zohoCustomerName}" (${zohoCustomerId})${domainChanged ? '; domain record re-mapped' : ''}`,
        userId: user.id,
        userEmailSnapshot: user.email,
      });

      count++;
    }

    this.logger.log(
      `Bulk customer transfer: ${count} subs → ${zohoCustomerName} (${zohoCustomerId}) by ${user.email}`,
    );
    return { success: true, count };
  }

  async remove(id: string, user: AuthUser) {
    const sub = await this.findOne(id);

    // Delete associated renewal history
    await this.prisma.renewalHistory.deleteMany({
      where: { subscriptionId: id },
    });

    // Delete subscription
    await this.prisma.subscription.delete({
      where: { id },
    });

    await this.auditLogs.logAction({
      entityType: 'subscription',
      entityId: id,
      action: 'delete',
      changeSummary: `Subscription ${sub.subscriptionNumber} for domain ${sub.domain?.domainName || id} deleted`,
      userId: user.id,
      userEmailSnapshot: user.email,
    });

    this.logger.log(`Deleted subscription ${id}`);
    return { deleted: true };
  }

  // ── Inline import (Zoho Docs panel → one-click create/enrich) ──────

  async inlineImportZohoDoc(dto: InlineImportZohoDocDto) {
    const isEstimate = dto.docSource === 'estimates';
    const primaryId  = isEstimate ? dto.quoteId : dto.invoiceId;
    if (!primaryId) {
      return { created: 0, enriched: 0, skipped: 0, errors: ['Missing document ID'] };
    }

    // Fetch the full document detail by ID (bypasses reference_number search which
    // matches Zoho's custom "Reference #" field, not the invoice_number).
    type DocDetail = {
      invoice_id?: string; invoice_number?: string;
      estimate_id?: string; estimate_number?: string;
      customer_id: string; customer_name: string;
      date: string;
      currency_code?: string; exchange_rate?: number;
      line_items: Array<{
        item_id?: string; name: string; quantity: number; rate: number;
        item_custom_fields?: Array<{ api_name: string; value: string | number }>;
        custom_fields?: Array<{ api_name: string; value: string | number }>;
      }>;
    };

    const kind = isEstimate ? 'estimate' : 'invoice';
    const doc = await this.zoho.getDocDetailCached<DocDetail>(dto.organizationId, kind, primaryId);
    if (!doc) {
      return { created: 0, enriched: 0, skipped: 0, errors: [`Document not found in Zoho: ${primaryId}`] };
    }

    // For an invoice, resolve the originating estimate to carry quote fields into history.
    let quoteId     = dto.quoteId     || (isEstimate ? primaryId : undefined);
    let quoteNumber = dto.quoteNumber || (isEstimate ? doc.estimate_number : undefined);
    let quoteDate   = dto.quoteDate;
    let quoteStatus = dto.quoteStatus;

    if (!isEstimate && doc.estimate_id && !dto.quoteId) {
      try {
        type EstDetail = { estimate_id: string; estimate_number?: string; date?: string; status?: string };
        const est = await this.zoho.getDocDetailCached<EstDetail>(dto.organizationId, 'estimate', doc.estimate_id);
        if (est) {
          quoteId     = est.estimate_id;
          quoteNumber = est.estimate_number;
          quoteDate   = est.date;
          quoteStatus = est.status;
        }
      } catch { /* non-critical — invoice imports fine without the linked quote */ }
    }

    const [fm] = await Promise.all([this.zoho.getItemFieldMappings(dto.organizationId, 'items')]);
    const domainCf    = (fm['domain_name']  as string | undefined) ?? 'cf_domain_name';
    const startDateCf = (fm['start_date']   as string | undefined) ?? 'cf_subscription_start_date';
    const endDateCf   = (fm['end_date']     as string | undefined) ?? 'cf_subscription_end_date';
    const costCf      = (fm['cost_price']   as string | undefined) ?? 'cf_cost_price';

    const docMeta = {
      invoiceId:     isEstimate ? undefined : (doc.invoice_id ?? primaryId),
      invoiceNumber: isEstimate ? undefined : (doc.invoice_number ?? dto.invoiceNumber),
      invoiceDate:   isEstimate ? undefined : doc.date,
      invoiceStatus: isEstimate ? undefined : dto.invoiceStatus,
      customerId:    doc.customer_id,
      customerName:  doc.customer_name,
      docDate:       doc.date,
      currency:      doc.currency_code ?? 'INR',
      exchangeRate:  doc.exchange_rate ?? 1,
      isEstimate,
      quoteId, quoteNumber, quoteDate, quoteStatus,
      businessType:  dto.businessType,
    };

    const candidates = this.buildInlineImportCandidates(
      doc.line_items, dto.organizationId, docMeta,
      { domainCf, startDateCf, endDateCf, costCf },
    );

    if (!candidates.length) {
      return { created: 0, enriched: 0, skipped: 0, errors: ['No line items with domain/dates found'] };
    }

    return this.importGrouped(candidates);
  }

  private buildInlineImportCandidates(
    lineItems: Array<{
      item_id?: string; name: string; quantity: number; rate: number;
      item_custom_fields?: Array<{ api_name: string; value: string | number }>;
      custom_fields?: Array<{ api_name: string; value: string | number }>;
    }>,
    organizationId: string,
    meta: {
      invoiceId?: string; invoiceNumber?: string; invoiceDate?: string;
      customerId: string; customerName: string;
      docDate: string; currency: string; exchangeRate: number;
      isEstimate: boolean;
      quoteId?: string; quoteNumber?: string; quoteDate?: string; quoteStatus?: string;
      businessType?: string;
    },
    fm: { domainCf: string; startDateCf: string; endDateCf: string; costCf: string },
  ): ImportSubscriptionDto[] {
    const cfVal = (cfs: Array<{ api_name: string; value: string | number }> | undefined, key: string) =>
      String(cfs?.find(c => c.api_name === key)?.value ?? '');

    const parseDate = (val: string) => {
      if (!val || /^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
      const p = val.split('/');
      return p.length === 3 ? `${p[2]}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}` : val;
    };

    const detectBillingCycle = (start: string, end: string): BillingCycle => {
      if (!start || !end) return BillingCycle.annual;
      const days = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86_400_000);
      if (days <= 35)  return BillingCycle.monthly;
      if (days <= 95)  return BillingCycle.quarterly;
      if (days <= 190) return BillingCycle.half_yearly;
      if (days <= 370) return BillingCycle.annual;
      if (days <= 740) return BillingCycle.biennial;
      return BillingCycle.triennial;
    };

    // Group line items by domain::item to build one subscription per unique pair
    type Group = {
      itemId: string; itemName: string; domain: string;
      start: string; end: string; qty: number; rate: number; cost: number;
    };
    const groups = new Map<string, Group>();

    for (const li of lineItems) {
      const cfs = li.item_custom_fields ?? li.custom_fields;
      const domain = cfVal(cfs, fm.domainCf);
      const start  = parseDate(cfVal(cfs, fm.startDateCf));
      const end    = parseDate(cfVal(cfs, fm.endDateCf));
      if (!domain || !start || !end) continue;

      const key = `${domain}::${li.item_id ?? li.name}`;
      if (!groups.has(key)) {
        groups.set(key, {
          itemId:   li.item_id ?? '',
          itemName: li.name,
          domain, start, end,
          qty:  li.quantity,
          rate: li.rate,
          cost: Number(cfVal(cfs, fm.costCf)) || 0,
        });
      }
    }

    const candidates: ImportSubscriptionDto[] = [];
    for (const g of groups.values()) {
      candidates.push({
        organizationId,
        zohoCustomerId:    meta.customerId,
        zohoCustomerName:  meta.customerName,
        zohoItemId:        g.itemId,
        zohoItemName:      g.itemName,
        domainName:        g.domain,
        quantity:          g.qty,
        subscriptionPrice: g.rate,
        costPrice:         g.cost,
        billingCycle:      detectBillingCycle(g.start, g.end),
        startDate:         g.start,
        endDate:           g.end,
        currency:          meta.currency,
        exchangeRate:      meta.exchangeRate,
        sourceIsEstimate:  meta.isEstimate,
        sourceQuoteStatus: meta.quoteStatus,
        lastInvoiceId:     meta.isEstimate ? undefined : meta.invoiceId,
        lastInvoiceNumber: meta.isEstimate ? undefined : meta.invoiceNumber,
        history: [{
          invoiceId:     meta.isEstimate ? undefined : meta.invoiceId,
          invoiceNumber: meta.isEstimate ? undefined : meta.invoiceNumber,
          invoiceDate:   meta.isEstimate ? undefined : (meta.invoiceDate ?? meta.docDate),
          startDate:     g.start,
          endDate:       g.end,
          quantity:      g.qty,
          price:         g.rate,
          businessType:  meta.businessType,
          quoteId:       meta.quoteId,
          quoteNumber:   meta.quoteNumber,
          quoteDate:     meta.quoteDate,
          quoteStatus:   meta.quoteStatus,
          currency:      meta.currency,
          exchangeRate:  meta.exchangeRate,
        }],
      });
    }

    return candidates;
  }

  // ------------------------------------------------------------------
  // Refresh Zoho Docs for a subscription row
  // Triggers a live Zoho sync for the subscription's customer (identical to the
  // customer-page "Re-sync" button), then returns all cached docs that have at
  // least one line item matching the subscription's domain — ready for the
  // inline popup to show quotes/invoices and offer sync/history actions.
  // ------------------------------------------------------------------
  async refreshZohoDocs(subscriptionId: string) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        id: true,
        startDate: true,
        endDate: true,
        quantity: true,
        subscriptionPrice: true,
        billingCycle: true,
        currency: true,
        exchangeRate: true,
        zohoCustomerId: true,
        zohoItemId: true,
        zohoItemName: true,
        organization: { select: { id: true } },
        domain: { select: { id: true, domainName: true } },
        renewalHistory: {
          select: {
            id: true,
            invoiceNumber: true,
            quoteNumber: true,
            businessType: true,
            renewalStatus: true,
            serviceStartDate: true,
            serviceEndDate: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!sub) throw new NotFoundException(`Subscription ${subscriptionId} not found`);
    if (!sub.zohoCustomerId) {
      throw new BadRequestException('Subscription has no Zoho customer linked');
    }

    const orgId = sub.organization.id;
    const domainName = sub.domain.domainName.trim().toLowerCase();

    // Trigger live Zoho sync — same call as the customer-page "Re-sync" button;
    // upserts zoho_customer_docs so the customer page also reflects fresh data.
    await this.zoho.getCustomerZohoDocs(orgId, sub.zohoCustomerId);

    // getCustomerZohoDocs only syncs doc *headers* — the domain lives on line items,
    // so pull + persist line items for this customer's docs before filtering, else the
    // match below would find nothing. Awaited so the re-read sees the fresh lines.
    await this.zoho.ensureCustomerDocLines(orgId, sub.zohoCustomerId);

    // Load all cached docs with their line items for this customer
    const allDocs = await this.prisma.zohoCustomerDoc.findMany({
      where: { organizationId: orgId, zohoCustomerId: sub.zohoCustomerId },
      include: { lines: { orderBy: { lineOrder: 'asc' } } },
    });

    // Keep only docs that have at least one line matching this domain;
    // strip lines for other domains so the frontend only sees relevant data.
    // Trim both sides — Zoho CF domains sometimes carry a stray trailing space.
    // Sort newest-first (latest invoice/quote on top) — dates are "yyyy-mm-dd"
    // strings, so localeCompare is chronological.
    const effDate = (d: { invoiceDate: string | null; quoteDate: string | null }) => {
      const dates = [d.invoiceDate, d.quoteDate].filter(Boolean) as string[];
      return dates.length ? dates.sort()[dates.length - 1] : '';
    };
    // Current and former names of the subscription's item (items get renamed in Zoho).
    const item = await this.prisma.zohoCache.findFirst({
      where: { organizationId: orgId, entityType: 'item', zohoId: sub.zohoItemId },
      select: { displayName: true, aliasNames: true },
    });
    const itemNames = [sub.zohoItemName, item?.displayName, ...(item?.aliasNames ?? [])];

    const docs = allDocs
      .map(doc => {
        const match = matchItemLine(
          doc.lines.filter(l => l.domain?.trim().toLowerCase() === domainName),
          itemNames,
        );
        return { ...doc, domainLines: match.lines, syncLine: match.syncLine, itemMatch: match.itemMatch };
      })
      .filter(doc => doc.domainLines.length > 0)
      .sort((a, b) => effDate(b).localeCompare(effDate(a)));

    return {
      subscription: {
        id: sub.id,
        startDate: sub.startDate,
        endDate: sub.endDate,
        quantity: sub.quantity,
        subscriptionPrice: sub.subscriptionPrice,
        billingCycle: sub.billingCycle,
        currency: sub.currency,
        exchangeRate: sub.exchangeRate,
        domainName: sub.domain.domainName,
        renewalHistory: sub.renewalHistory,
      },
      docs,
    };
  }
}
