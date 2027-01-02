import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { getPdfSandboxStatus, type PdfSandboxStatus } from '@/lib/pdfSecurityScan';
import { useFolioStore } from '@/store/useFolioStore';

interface PdfSecurityBannerProps {
  docHash: string;
}

export const PdfSecurityBanner: React.FC<PdfSecurityBannerProps> = ({ docHash }) => {
  const report = useFolioStore((s) => s.securityReports[docHash]);
  const isSafeMode = useFolioStore((s) => Boolean(s.safeModeDocs[docHash]));
  const dismissed = useFolioStore((s) => Boolean(s.dismissedSecurityBanners[docHash]));
  const dismissSecurityBanner = useFolioStore((s) => s.dismissSecurityBanner);
  const closeTab = useFolioStore((s) => s.closeTab);
  const [expanded, setExpanded] = useState(false);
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

  if (!report || dismissed || report.riskLevel === 'safe') {
    return null;
  }

  const isHigh = report.riskLevel === 'high';
  const notableFindings = report.findings.filter((f) => f.severity !== 'info');
  const accentColor = isHigh ? '#dc2626' : '#d97706';
  const topTitles = notableFindings
    .slice(0, 2)
    .map((f) => f.title)
    .join(', ');

  return (
    <div
      className="border-b text-xs shrink-0 z-20"
      style={{
        backgroundColor: isHigh
          ? 'color-mix(in srgb, #dc2626 10%, var(--bg-surface))'
          : 'color-mix(in srgb, #d97706 10%, var(--bg-surface))',
        borderColor: isHigh
          ? 'color-mix(in srgb, #dc2626 35%, var(--border-subtle))'
          : 'color-mix(in srgb, #d97706 35%, var(--border-subtle))',
        color: 'var(--text-ink)',
      }}
    >
      <div className="px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldAlert size={15} className="shrink-0" style={{ color: accentColor }} />
          <span className="font-semibold shrink-0" style={{ color: accentColor }}>
            {isHigh ? 'High-Risk PDF Content' : 'PDF Security Notice'}
          </span>
          <span className="truncate" style={{ color: 'var(--text-ink)' }}>
            {notableFindings.length} item{notableFindings.length === 1 ? '' : 's'} flagged
            {topTitles ? ` (${topTitles})` : ''} —{' '}
            {isSafeMode
              ? 'Safe View active: forms, annotations, scripts & indexing are disabled.'
              : 'active scripts & XFA are disabled.'}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border font-medium cursor-pointer hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <span>{expanded ? 'Hide Details' : 'Inspect Findings'}</span>
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>

          {isHigh && (
            <button
              type="button"
              onClick={() => closeTab(docHash)}
              className="px-2 py-1 rounded border font-medium cursor-pointer hover:opacity-90"
              style={{
                backgroundColor: accentColor,
                borderColor: accentColor,
                color: '#ffffff',
              }}
            >
              Close PDF
            </button>
          )}

          <button
            type="button"
            onClick={() => dismissSecurityBanner(docHash)}
            className="w-6 h-6 flex items-center justify-center rounded folio-hover cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Dismiss security notice"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {expanded && (
        <div
          className="px-4 pb-3 pt-2 border-t space-y-2"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
            <span>PDF v{report.pdfVersion ?? 'unknown'}</span>
            <span>EOF trailer: {report.hasEof ? 'present' : 'missing'}</span>
            {report.leadingBytes > 0 && <span>Leading offset: {report.leadingBytes} B</span>}
            {report.trailingBytes > 0 && <span>Trailing bytes: {report.trailingBytes} B</span>}
            {report.obfuscatedNames > 0 && <span>Hex-escaped keys: {report.obfuscatedNames}</span>}
            <span>Scanned in {report.elapsedMs}ms</span>
            {sandboxStatus && (() => {
              const fallbackDetail = sandboxStatus.details.find((d) =>
                d.startsWith('AppContainer fallback:')
              );
              const isAppContainer = sandboxStatus.mode === 'os-sandbox-appcontainer';
              const isLowIl = sandboxStatus.mode === 'os-sandbox-low-il';
              const statusColor = isAppContainer
                ? '#15803d'
                : isLowIl
                  ? '#b45309'
                  : sandboxStatus.active
                    ? '#15803d'
                    : sandboxStatus.mode === 'in-process-fallback'
                      ? '#d97706'
                      : 'var(--text-muted)';
              return (
                <span style={{ color: statusColor }} title={fallbackDetail ?? sandboxStatus.details.join(' · ')}>
                  Sandbox:{' '}
                  {isAppContainer
                    ? 'OS-Isolated (AppContainer)'
                    : isLowIl
                      ? 'OS-Isolated (Low-IL)'
                      : sandboxStatus.active
                        ? 'OS-Isolated'
                        : sandboxStatus.mode === 'in-process-fallback'
                          ? 'Unavailable (Safe View uses WebView2 PDF.js)'
                          : sandboxStatus.mode}
                  {fallbackDetail ? ` — ${fallbackDetail}` : ''}
                </span>
              );
            })()}
          </div>

          {report.isEncrypted && (
            <p className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
              Note: This PDF uses encryption; encrypted object streams cannot be statically inspected
              before unlocking.
            </p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {report.findings.map((f) => {
              const badgeColor =
                f.severity === 'high'
                  ? '#dc2626'
                  : f.severity === 'warning'
                    ? '#d97706'
                    : 'var(--text-muted)';
              return (
                <div
                  key={f.code}
                  className="rounded-lg border px-3 py-2 space-y-0.5"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium flex items-center gap-1.5">
                      {f.severity === 'info' ? (
                        <ShieldCheck size={12} style={{ color: badgeColor }} />
                      ) : (
                        <ShieldAlert size={12} style={{ color: badgeColor }} />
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
        </div>
      )}
    </div>
  );
};
