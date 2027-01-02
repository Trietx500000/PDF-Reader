import React, { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react';
import { getPdfSandboxStatus, type PdfSandboxStatus } from '@/lib/pdfSecurityScan';
import { useFolioStore } from '@/store/useFolioStore';

interface PdfQuarantineGateProps {
  docHash: string;
  fileName: string;
}

export const PdfQuarantineGate: React.FC<PdfQuarantineGateProps> = ({ docHash, fileName }) => {
  const report = useFolioStore((s) => s.securityReports[docHash]);
  const approveSafeViewOpen = useFolioStore((s) => s.approveSafeViewOpen);
  const rejectQuarantinedDocument = useFolioStore((s) => s.rejectQuarantinedDocument);
  const closeTab = useFolioStore((s) => s.closeTab);
  const [opening, setOpening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sandboxStatus, setSandboxStatus] = useState<PdfSandboxStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getPdfSandboxStatus().then((st) => {
      if (!cancelled) setSandboxStatus(st);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const findings = report?.findings ?? [];
  const highFindings = findings.filter((f) => f.severity === 'high');
  const otherFindings = findings.filter((f) => f.severity !== 'high');

  const handleOpenSafeView = async () => {
    setOpening(true);
    try {
      await approveSafeViewOpen(docHash);
    } finally {
      setOpening(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await rejectQuarantinedDocument(docHash);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center p-3 sm:p-6 pb-[calc(5rem+var(--safe-bottom))] md:pb-6"
      style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-ink)' }}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border shadow-lg p-4 sm:p-6 space-y-5 my-auto"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'color-mix(in srgb, #dc2626 40%, var(--border-subtle))',
        }}
      >
        <div className="flex items-start gap-3.5">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
            style={{
              backgroundColor: 'color-mix(in srgb, #dc2626 14%, var(--bg-paper))',
              color: '#dc2626',
            }}
          >
            <ShieldAlert size={22} />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight" style={{ color: '#dc2626' }}>
                Paused Before Opening — High-Risk PDF Detected
              </h2>
            </div>
            <p className="text-xs font-mono truncate" style={{ color: 'var(--text-muted)' }}>
              {fileName}
            </p>
            <p className="text-xs leading-relaxed pt-1" style={{ color: 'var(--text-ink)' }}>
              Folio scanned this document before handing it to the PDF renderer and blocked parsing
              because {highFindings.length || 1} high-risk threat
              {highFindings.length === 1 ? ' was' : 's were'} found. The file has{' '}
              <strong>not</strong> been rendered or indexed yet.
            </p>
          </div>
        </div>

        {report && (
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono px-3 py-2 rounded-lg border"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <span>PDF v{report.pdfVersion ?? 'unknown'}</span>
            <span>EOF trailer: {report.hasEof ? 'present' : 'missing'}</span>
            {report.leadingBytes > 0 && <span>Leading offset: {report.leadingBytes} B</span>}
            {report.trailingBytes > 0 && <span>Trailing bytes: {report.trailingBytes} B</span>}
            {report.obfuscatedNames > 0 && <span>Hex-escaped keys: {report.obfuscatedNames}</span>}
            <span>Pre-parse scan: {report.elapsedMs}ms</span>
          </div>
        )}

        <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
          {[...highFindings, ...otherFindings].map((f) => {
            const badgeColor =
              f.severity === 'high'
                ? '#dc2626'
                : f.severity === 'warning'
                  ? '#d97706'
                  : 'var(--text-muted)';
            return (
              <div
                key={f.code}
                className="rounded-lg border px-3 py-2.5 space-y-0.5"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor:
                    f.severity === 'high'
                      ? 'color-mix(in srgb, #dc2626 35%, var(--border-subtle))'
                      : 'var(--border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold flex items-center gap-1.5">
                    {f.severity === 'info' ? (
                      <ShieldCheck size={13} style={{ color: badgeColor }} />
                    ) : (
                      <ShieldAlert size={13} style={{ color: badgeColor }} />
                    )}
                    {f.title}
                  </span>
                  <span className="text-[10px] font-mono uppercase" style={{ color: badgeColor }}>
                    {f.severity} ×{f.count}
                  </span>
                </div>
                <p className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  {f.detail}
                </p>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t" style={{ borderColor: 'var(--divider-hairline)' }}>
          <button
            type="button"
            disabled={opening || deleting}
            onClick={() => closeTab(docHash)}
            className="text-xs px-3 py-1.5 rounded-lg folio-hover cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--text-muted)' }}
          >
            Back to Desk
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={opening || deleting}
              onClick={() => void handleOpenSafeView()}
              className="inline-flex items-center gap-1.5 text-xs font-medium px-3.5 py-2 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-ink)',
              }}
            >
              <ShieldOff size={14} />
              <span>{opening ? 'Opening Safe View…' : 'Open Anyway (Safe View)'}</span>
            </button>

            <button
              type="button"
              disabled={opening || deleting}
              onClick={() => void handleDelete()}
              className="inline-flex items-center gap-1.5 text-xs font-semibold px-3.5 py-2 rounded-lg cursor-pointer hover:opacity-90 disabled:opacity-50"
              style={{
                backgroundColor: '#dc2626',
                color: '#ffffff',
              }}
            >
              <Trash2 size={14} />
              <span>{deleting ? 'Removing…' : 'Close & Delete PDF'}</span>
            </button>
          </div>
        </div>

        <p className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
          Safe View disables PDF form &amp; annotation rendering, scripts, XFA, high-zoom tiling, and
          background search indexing.
          {sandboxStatus?.active
            ? (() => {
                const fallbackDetail = sandboxStatus.details.find((d) =>
                  d.startsWith('AppContainer fallback:')
                );
                const summary = sandboxStatus.details
                  .filter((d) => d !== fallbackDetail)
                  .slice(0, 3);
                if (fallbackDetail) summary.push(fallbackDetail);
                return ` Native PDFium also runs inside an OS-isolated sandbox (${sandboxStatus.mode === 'os-sandbox-appcontainer' ? 'AppContainer' : sandboxStatus.mode === 'os-sandbox-low-il' ? 'Low-IL' : sandboxStatus.mode}: ${summary.join(' · ')}).`;
              })()
            : sandboxStatus?.mode === 'in-process-fallback'
              ? ' Native OS sandbox is unavailable, so Safe View will route this PDF through the memory-safe PDF.js Web Worker instead of in-process PDFium.'
              : ''}
        </p>
      </div>
    </div>
  );
};
