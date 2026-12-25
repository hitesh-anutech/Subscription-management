'use client';

import { useEffect } from 'react';
import { CheckCircle2, AlertTriangle, X } from 'lucide-react';

export interface ResultPopupProps {
  open: boolean;
  variant: 'success' | 'error';
  title?: string;
  message: string;
  confirmLabel?: string;
  onClose: () => void;
}

/**
 * Centered modal popup for a one-off success / error result (e.g. "subscription
 * created" or a duplicate-conflict error). Dismiss via the button, the ✕, the
 * backdrop, or Esc/Enter.
 */
export function ResultPopup({ open, variant, title, message, confirmLabel = 'OK', onClose }: ResultPopupProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' || e.key === 'Enter') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const isSuccess = variant === 'success';
  const accent = isSuccess
    ? { ring: 'bg-emerald-100 text-emerald-600', btn: 'bg-emerald-600 hover:bg-emerald-700', title: 'text-emerald-800' }
    : { ring: 'bg-red-100 text-red-600',         btn: 'bg-red-600 hover:bg-red-700',         title: 'text-red-800' };

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-sm animate-fade-in"
      onMouseDown={onClose}
    >
      <div
        className="bg-white rounded-2xl border border-slate-200/80 shadow-2xl w-full max-w-sm overflow-hidden relative"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 text-slate-300 hover:text-slate-500 p-1 rounded-lg hover:bg-slate-100 transition-colors"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="px-6 pt-7 pb-5 text-center">
          <div className={`mx-auto mb-4 w-12 h-12 rounded-full flex items-center justify-center ${accent.ring}`}>
            {isSuccess ? <CheckCircle2 className="w-6 h-6" /> : <AlertTriangle className="w-6 h-6" />}
          </div>
          <h3 className={`text-base font-bold mb-1.5 ${accent.title}`}>
            {title ?? (isSuccess ? 'Success' : 'Error')}
          </h3>
          <p className="text-sm text-slate-600 leading-relaxed whitespace-pre-line">{message}</p>
        </div>

        <div className="px-6 pb-6 flex justify-center">
          <button
            type="button"
            onClick={onClose}
            autoFocus
            className={`px-6 py-2.5 text-white text-sm font-semibold rounded-lg transition-colors ${accent.btn}`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
