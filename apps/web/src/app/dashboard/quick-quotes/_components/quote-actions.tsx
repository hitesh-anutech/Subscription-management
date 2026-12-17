'use client';

import { useState, useEffect, useRef, useTransition } from 'react';
import { sendQuoteAction, deleteQuoteAction, previewQuoteEmailAction, type QuoteEmailPreview } from '../actions';

export function QuoteActions({
  quoteId,
  status,
  publicUrl,
  leadEmail,
}: {
  quoteId: string;
  status: string;
  publicUrl: string | null;
  leadEmail?: string | null;
}) {
  const [, startTransition] = useTransition();
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<string | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [recipient, setRecipient] = useState(leadEmail ?? '');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<QuoteEmailPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // The programmatic prefill sets `message`, which would otherwise trigger an
  // immediate (redundant) debounce fetch identical to the initial load.
  const skipNextDebounce = useRef(false);

  const canSend = ['Draft', 'Sent', 'Viewed'].includes(status);
  const isResend = status !== 'Draft';
  const canDelete = status === 'Draft';
  // Copy Link only while the quote is still open for a decision —
  // an Accepted/Rejected/Expired quote's link shouldn't be shared around.
  const canCopyLink = !!publicUrl && ['Sent', 'Viewed'].includes(status);

  // Load the default cover message + initial email preview when the dialog opens.
  useEffect(() => {
    if (!composeOpen || loaded) return;
    let cancelled = false;
    setPreviewLoading(true);
    previewQuoteEmailAction(quoteId)
      .then((res) => {
        if (cancelled) return;
        skipNextDebounce.current = true;
        setMessage(res.defaultMessage);
        setPreview(res);
        setLoaded(true);
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [composeOpen, loaded, quoteId]);

  // Re-render the preview (debounced) as the user edits the cover message.
  useEffect(() => {
    if (!composeOpen || !loaded) return;
    if (skipNextDebounce.current) { skipNextDebounce.current = false; return; }
    const handle = setTimeout(() => {
      setPreviewLoading(true);
      previewQuoteEmailAction(quoteId, message)
        .then((res) => setPreview(res))
        .catch(() => {})
        .finally(() => setPreviewLoading(false));
    }, 450);
    return () => clearTimeout(handle);
  }, [message, composeOpen, loaded, quoteId]);

  const closeCompose = () => {
    setComposeOpen(false);
    setLoaded(false);
    setPreview(null);
    setMessage('');
  };

  const doSend = (email?: string) => {
    setSending(true);
    closeCompose();
    startTransition(async () => {
      try {
        const result = await sendQuoteAction(quoteId, email, message);
        if (result.emailSent) {
          setSendResult(`✓ Quote email sent to ${result.emailTo}`);
        } else if (result.emailError) {
          setSendResult(`⚠ Link बन गया, लेकिन email fail: ${result.emailError}`);
        } else {
          setSendResult('✓ Quote sent — link Copy Link button से share करो');
        }
      } catch (err) {
        setSendResult(`✕ ${err instanceof Error ? err.message : 'Send failed'}`);
      } finally {
        setSending(false);
      }
    });
  };

  const copyLink = () => {
    if (!publicUrl) return;
    void navigator.clipboard.writeText(publicUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex gap-2">
        {canCopyLink && (
          <button onClick={copyLink}
            className="px-3 py-2 border border-slate-300 text-slate-600 text-sm rounded-lg hover:bg-slate-50">
            {copied ? '✓ Copied!' : '🔗 Copy Link'}
          </button>
        )}
        {canSend && (
          <button onClick={() => setComposeOpen(true)} disabled={sending}
            className="px-4 py-2 bg-green-600 hover:bg-green-700 disabled:bg-green-400 text-white text-sm font-semibold rounded-lg">
            {sending ? 'Sending…' : isResend ? '↩ Resend Quote' : '📤 Send Quote'}
          </button>
        )}
        {canDelete && (
          <button
            onClick={() => {
              if (confirm('इस Draft quote को delete करें?')) {
                startTransition(() => deleteQuoteAction(quoteId));
              }
            }}
            className="px-3 py-2 border border-red-200 text-red-600 text-sm rounded-lg hover:bg-red-50">
            Delete
          </button>
        )}
      </div>
      {/* Result pop-up — confirms send success / warning / failure */}
      {sendResult && (() => {
        const kind = sendResult.startsWith('✓') ? 'success'
          : sendResult.startsWith('⚠') ? 'warn' : 'error';
        const body = sendResult.replace(/^[✓⚠✕]\s*/, '');
        const theme = {
          success: { ring: 'bg-green-100 text-green-600', btn: 'bg-green-600 hover:bg-green-700', icon: '✓', title: 'Quote Sent!' },
          warn:    { ring: 'bg-amber-100 text-amber-600', btn: 'bg-amber-600 hover:bg-amber-700', icon: '!', title: 'Email नहीं गया' },
          error:   { ring: 'bg-red-100 text-red-600',     btn: 'bg-red-600 hover:bg-red-700',     icon: '✕', title: 'Send Failed' },
        }[kind];
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
            onClick={() => setSendResult(null)}>
            <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6 text-center space-y-4"
              onClick={(e) => e.stopPropagation()}>
              <div className={`mx-auto w-14 h-14 rounded-full flex items-center justify-center text-3xl font-bold ${theme.ring}`}>
                {theme.icon}
              </div>
              <div className="space-y-1">
                <h3 className="text-lg font-semibold text-slate-800">{theme.title}</h3>
                <p className="text-sm text-slate-600 break-words">{body}</p>
              </div>
              <button onClick={() => setSendResult(null)}
                className={`w-full px-4 py-2.5 text-white text-sm font-semibold rounded-lg ${theme.btn}`}>
                OK
              </button>
            </div>
          </div>
        );
      })()}

      {/* Compose modal */}
      {composeOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onClick={closeCompose}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-4 text-left"
            onClick={(e) => e.stopPropagation()}>
            <div>
              <h3 className="text-base font-semibold text-slate-800">
                {isResend ? '↩ Resend Quote' : '📤 Send Quote'}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                {isResend
                  ? 'Customer को quote दोबारा email होगा — public link वही रहेगा, validity refresh हो जाएगी।'
                  : 'Customer को quote email होगा (public link के साथ), और quote का status Sent हो जाएगा।'}
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">To</label>
              <input
                type="email"
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                placeholder="customer@example.com"
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Cover message
                <span className="font-normal text-slate-400"> — email के ऊपर जो intro जाएगा (edit कर सकते हैं)</span>
              </label>
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                disabled={!loaded}
                rows={4}
                placeholder={loaded ? '' : 'Loading…'}
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-green-500 disabled:bg-slate-50"
              />
              <p className="text-xs text-slate-400 mt-1">
                Items, totals और terms नीचे quote से अपने आप बनते हैं — सिर्फ ऊपर का message editable है।
              </p>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-sm font-medium text-slate-700">
                  Preview — customer को ऐसा दिखेगा
                </label>
                {previewLoading && <span className="text-xs text-slate-400">updating…</span>}
              </div>
              {preview?.subject && (
                <div className="text-xs text-slate-500 mb-1.5 truncate">
                  <span className="font-medium text-slate-600">Subject:</span> {preview.subject}
                </div>
              )}
              <iframe
                title="Email preview"
                sandbox=""
                srcDoc={preview?.html ?? '<p style="font-family:sans-serif;color:#94a3b8;padding:16px">Loading preview…</p>'}
                className="w-full h-80 rounded-lg border border-slate-200 bg-white"
              />
            </div>

            <div className="flex items-center justify-between pt-1">
              <button
                onClick={() => doSend(undefined)}
                className="text-xs text-slate-500 hover:text-slate-700 underline underline-offset-2">
                सिर्फ link banao (email नहीं)
              </button>
              <div className="flex gap-2">
                <button onClick={closeCompose}
                  className="px-3.5 py-2 border border-slate-300 text-slate-600 text-sm rounded-lg hover:bg-slate-50">
                  Cancel
                </button>
                <button
                  onClick={() => doSend(recipient.trim())}
                  disabled={!recipient.trim()}
                  className="px-4 py-2 bg-green-600 hover:bg-green-700 disabled:bg-green-300 text-white text-sm font-semibold rounded-lg">
                  ✉ Send Email
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
