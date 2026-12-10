import { useEffect, useState, useRef } from 'react';
import html2pdf from 'html2pdf.js';
import { printableClone } from '../../shared/lib/pdfExport';
import { supabase } from '../../shared/lib/supabase';
import { isOfficeVisit } from '../../shared/lib/officeDevice';
import { DEFAULT_ESTIMATE_DISCLAIMERS } from '../../shared/data/estimateDisclaimers';
import { priceMode, sectionPrice, estimateTotal } from '../../shared/lib/estimatePricing';
import EstimateDiscountLines from '../../shared/components/EstimateDiscountLines';
import SignatureFlow from '../../shared/components/SignatureFlow';
import EstimatePhotoBlock from '../../shared/components/EstimatePhotos/EstimatePhotoBlock';
import ImageLightbox from '../../shared/components/ui/ImageLightbox';
import { estimatePhotoList } from '../../shared/lib/estimatePhotos';

// Public, auth-less page that renders a single estimate.
// URL: /estimate-view/:id  — ID is pulled from the path.
// The client receives this URL in the email and can use browser "Print"
// → "Save as PDF" to get a polished file.

// Default closing message shown on every estimate. Sellers can override
// on a per-estimate basis via the customer_message column.
const DEFAULT_CUSTOMER_MESSAGE =
  'Once estimate is approved, we will send the final contract along with a payment schedule and deposit requested. Thanks for choosing Omega Development. We look forward to working together.';

function money(n) {
  return `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtEstimateNumber(n) {
  if (n == null || n === '') return '—';
  return `OM-${n}`;
}

// Rough monthly-payment estimate used in the Acorn Finance card. We
// intentionally pick Acorn's "Best APR" (7.99%) and a 7-year (84 month)
// term — the longest term in the middle of their range — so the number
// reads attractive without overpromising. The card labels this as
// "estimated", so real terms always come from Acorn after credit pull.
function monthlyPaymentEstimate(amount, aprPct = 7.99, months = 84) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const r = (aprPct / 100) / 12;
  if (r === 0) return Math.round(n / months);
  const factor = Math.pow(1 + r, months);
  return Math.round(n * (r * factor) / (factor - 1));
}

export default function EstimateView() {
  const [loading, setLoading] = useState(true);
  const [estimate, setEstimate] = useState(null);
  const [job, setJob] = useState(null);
  const [company, setCompany] = useState(null);
  const [err, setErr] = useState(null);
  const [downloading, setDownloading] = useState(false);
  const [viewer, setViewer] = useState(null); // index into the estimate's photos (migration 089)
  const contentRef = useRef(null);

  useEffect(() => {
    const id = window.location.pathname.split('/').pop();
    if (!id) { setErr('Missing estimate id'); setLoading(false); return; }
    (async () => {
      try {
        const [{ data: e }, { data: c }] = await Promise.all([
          supabase.from('estimates').select('*').eq('id', id).maybeSingle(),
          supabase.from('company_settings').select('*').order('updated_at', { ascending: false }).limit(1).maybeSingle(),
        ]);
        if (!e) throw new Error('Estimate not found');
        const { data: j } = await supabase.from('jobs').select('*').eq('id', e.job_id).maybeSingle();
        setEstimate(e); setJob(j || null); setCompany(c || null);

        // Best-effort open beacon. Co-located inside send-estimate.js
        // (action: 'opened') because Vercel Hobby caps total functions
        // at 12. The endpoint stamps client_opened_at and emails Omega
        // only on the FIRST open per estimate — repeated reloads from
        // the same client won't spam. Fire-and-forget.
        // Office visits (logged-in browsers, ?office=1 links) don't count.
        if (!isOfficeVisit()) try {
          fetch('/api/send-estimate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ estimateId: id, action: 'opened' }),
            keepalive: true,
          }).catch(() => {});
        } catch { /* ignore */ }
      } catch (er) {
        setErr(er?.message || String(er));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  if (loading) return <p style={{ padding: 40, fontFamily: 'sans-serif' }}>Loading estimate…</p>;
  if (err)     return <p style={{ padding: 40, fontFamily: 'sans-serif', color: '#b00' }}>{err}</p>;
  if (!estimate) return null;

  const sections = Array.isArray(estimate.sections) ? estimate.sections : [];
  // Every photo in reading order — one sequence for the full-screen viewer.
  const photoList = estimatePhotoList(estimate);
  const openPhoto = (p) => {
    const i = photoList.findIndex((x) => (x.id && x.id === p.id) || x.url === p.url);
    if (i >= 0) setViewer(i);
  };
  const total = estimateTotal(estimate);
  // 'breakdown' = price per item · 'section' = price per section · 'single' = total only
  const mode = priceMode(estimate.display_mode);

  const companyLines = [company?.address, company?.phone, company?.email].filter(Boolean);
  const customerLines = [job?.client_name, job?.address, job?.client_phone, job?.client_email].filter(Boolean);

  const handleDownloadPDF = async () => {
    if (!contentRef.current || downloading) return;
    setDownloading(true);
    try {
      const estNum = estimate.estimate_number ? `OM-${estimate.estimate_number}` : estimate.id.slice(0, 8);
      const clientName = (job?.client_name || 'Estimate').replace(/[^a-zA-Z0-9 ]/g, '').replace(/\s+/g, '_');
      const filename = `Omega_Estimate_${estNum}_${clientName}.pdf`;

      await html2pdf()
        .set({
          margin: [8, 4, 8, 4],
          filename,
          image: { type: 'jpeg', quality: 0.95 },
          html2canvas: {
            scale: 2,
            useCORS: true,
            ignoreElements: (el) => el.classList?.contains('no-print'),
          },
          jsPDF: { unit: 'mm', format: 'letter', orientation: 'portrait' },
          pagebreak: { mode: ['avoid-all', 'css', 'legacy'] },
        })
        .from(printableClone(contentRef.current))
        .save();
    } catch (pdfErr) {
      console.error('PDF download failed:', pdfErr);
      alert('Failed to generate PDF. Please try using Print instead.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div style={{ padding: '32px 16px', background: '#f5f5f3', minHeight: '100vh', fontFamily: '-apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif', color: '#2C2C2A' }}>
      <div style={{ maxWidth: 780, margin: '0 auto' }}>

        {/* Action buttons — hidden on print */}
        <div className="no-print" style={{ marginBottom: 16, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            onClick={() => { try { window.close(); } catch(e) {} }}
            style={{ padding: '10px 16px', borderRadius: 8, border: '1px solid #d1d1d1', background: 'white', color: '#2C2C2A', fontWeight: 600, cursor: 'pointer' }}
          >
            ← Close
          </button>
          <button
            onClick={() => window.print()}
            style={{ padding: '10px 16px', borderRadius: 8, border: '2px solid #E8732A', background: 'white', color: '#E8732A', fontWeight: 700, cursor: 'pointer' }}
          >
            🖨️ Print
          </button>
          <button
            onClick={handleDownloadPDF}
            disabled={downloading}
            style={{ padding: '10px 16px', borderRadius: 8, border: 'none', background: downloading ? '#ccc' : '#E8732A', color: 'white', fontWeight: 700, cursor: downloading ? 'wait' : 'pointer', opacity: downloading ? 0.7 : 1 }}
          >
            {downloading ? '⏳ Generating…' : '📄 Download PDF'}
          </button>
        </div>

        <div ref={contentRef} style={{ background: 'white', padding: 32, borderRadius: 8, boxShadow: '0 2px 12px rgba(0,0,0,0.05)' }}>

          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              <tr>
                <td style={{ verticalAlign: 'top' }}>
                  {company?.logo_url ? (
                    <img
                      src={company.logo_url}
                      alt={company?.company_name || 'Omega Development'}
                      style={{ height: 72, width: 'auto', display: 'block' }}
                    />
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <img
                        src="/logo.png"
                        alt="Omega Development"
                        style={{ height: 64, width: 64, display: 'block' }}
                      />
                      <div style={{ lineHeight: 1 }}>
                        <div style={{ fontSize: 22, fontWeight: 900, color: '#2C2C2A', letterSpacing: '-0.02em' }}>
                          OMEGA<span style={{ color: '#E8732A' }}>DEVELOPMENT</span>
                        </div>
                        <div style={{ fontSize: 10, fontWeight: 600, color: '#6b6b6b', letterSpacing: '.18em', marginTop: 6 }}>
                          RENOVATIONS &amp; CONSTRUCTION
                        </div>
                      </div>
                    </div>
                  )}
                  <div style={{ fontSize: 12, color: '#555', lineHeight: 1.6, marginTop: 12 }}>
                    {companyLines.map((l, i) => <div key={i}>{l}</div>)}
                  </div>
                </td>
                <td style={{ verticalAlign: 'top', textAlign: 'right' }}>
                  <div style={{ fontSize: 32, fontWeight: 900 }}>Estimate</div>
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    <div><strong style={{ color: '#6b6b6b', letterSpacing: '.08em', textTransform: 'uppercase' }}>Estimate #</strong> &nbsp; {fmtEstimateNumber(estimate.estimate_number)}</div>
                    <div><strong style={{ color: '#6b6b6b', letterSpacing: '.08em', textTransform: 'uppercase' }}>Date</strong> &nbsp; {new Date(estimate.created_at || Date.now()).toLocaleDateString()}</div>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 24 }}>
            <tbody>
              <tr>
                <td style={{ width: '50%', paddingRight: 12, verticalAlign: 'top' }}>
                  <Block title="Customer" lines={customerLines} />
                </td>
                <td style={{ width: '50%', paddingLeft: 12, verticalAlign: 'top' }}>
                  <Block title="Service Location" lines={customerLines} />
                </td>
              </tr>
            </tbody>
          </table>

          {estimate.header_description && (
            <div style={{ marginTop: 20, background: '#fafafa', border: '1px solid #eee', borderRadius: 6, padding: 14 }}>
              <Kicker>Description</Kicker>
              <div style={{ fontSize: 13, color: '#333', whiteSpace: 'pre-line', lineHeight: 1.6, marginTop: 8 }}>
                {estimate.header_description}
              </div>
            </div>
          )}

          {sections.map((sec, i) => (
            <div key={i} style={{ marginTop: 24 }}>
              {mode === 'section' ? (
                // Price by Section — the section's one price sits on its header.
                <div style={{ background: '#2C2C2A', color: 'white', padding: '10px 16px', fontSize: 14, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }}>
                  <span>{sec.title}</span>
                  <span style={{ fontVariantNumeric: 'tabular-nums', letterSpacing: 0, whiteSpace: 'nowrap' }}>{money(sectionPrice(sec, mode))}</span>
                </div>
              ) : (
                <div style={{ background: '#2C2C2A', color: 'white', padding: '10px 16px', fontSize: 14, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', textAlign: 'center' }}>
                  {sec.title}
                </div>
              )}
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #e5e5e5', background: '#fafafa' }}>
                    <th style={{ textAlign: 'left', padding: '8px 12px', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: '#6b6b6b' }}>Description</th>
                    {mode === 'breakdown' && <th style={{ textAlign: 'right', padding: '8px 12px', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: '#6b6b6b', width: 120 }}>Price</th>}
                  </tr>
                </thead>
                <tbody>
                  {(sec.items || []).map((it, j) => (
                    <tr key={j} style={{ borderBottom: '1px solid #f1f1f1', verticalAlign: 'top' }}>
                      <td style={{ padding: 12 }}>
                        <div style={{ fontWeight: 700, marginBottom: 4 }}>{it.description}</div>
                        <div style={{ color: '#555', fontSize: 12, whiteSpace: 'pre-line', lineHeight: 1.6 }}>{it.scope}</div>
                      </td>
                      {mode === 'breakdown' && <td style={{ padding: 12, textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>{money(it.price)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              <EstimatePhotoBlock photos={sec.photos} onOpen={openPhoto} />
            </div>
          ))}

          {/* Photos & references gallery (migration 089) */}
          {(estimate.photos || []).length > 0 && (
            <div style={{ marginTop: 14 }}>
              <EstimatePhotoBlock
                photos={estimate.photos}
                onOpen={openPhoto}
                header={(
                  <div style={{ background: '#2C2C2A', color: 'white', padding: '10px 16px', marginBottom: 14, fontSize: 14, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', textAlign: 'center' }}>
                    Photos &amp; References
                  </div>
                )}
              />
            </div>
          )}

          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 28 }}>
            <tbody>
              <tr>
                <td style={{ verticalAlign: 'top', width: '60%', paddingRight: 12 }}>
                  <div style={{ background: '#fafafa', border: '1px solid #eee', padding: 16, borderRadius: 6 }}>
                    <Kicker>Customer Message</Kicker>
                    <div style={{ fontSize: 13, color: '#333', whiteSpace: 'pre-line', lineHeight: 1.6, marginTop: 8 }}>
                      {estimate.customer_message || DEFAULT_CUSTOMER_MESSAGE}
                    </div>
                  </div>
                </td>
                <td style={{ verticalAlign: 'top', width: '40%', paddingLeft: 12, textAlign: 'right' }}>
                  <EstimateDiscountLines estimate={estimate} style={{ marginBottom: 10, textAlign: 'left' }} />
                  <Kicker>Estimate Total</Kicker>
                  <div style={{ fontSize: 34, color: '#E8732A', fontWeight: 900, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                    {money(total)}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          {/* ─── Acorn Finance — optional financing offer.
                Wrapped in a light-grey "extra area" so the customer
                clearly sees this is separate from the estimate body.
                Hidden on print so the saved-PDF version stays clean.
                Toggle: estimate.show_financing (default true) — Brenda can
                disable per-job in the EstimateBuilder. ─── */}
          {estimate.show_financing !== false && total > 0 && (() => {
            const loanAmount = Math.round(Number(total) || 0);
            const monthly    = monthlyPaymentEstimate(loanAmount);
            const acornUrl   = `https://www.acornfinance.com/pre-qualify/?d=O6LD4&utm_medium=web_pre_qual_link&loanAmount=${loanAmount}`;
            return (
              <div
                className="no-print"
                style={{
                  marginTop: 28,
                  padding: 22,
                  background: '#f3f2ef',          // light grey "extra area"
                  border: '1px solid #e5e3df',
                  borderRadius: 12,
                }}
              >
                {/* Third-party label — visible cue that this is from a partner */}
                <div style={{
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: 1.2,
                  textTransform: 'uppercase',
                  color: '#9a9a96',
                  marginBottom: 10,
                  textAlign: 'center',
                }}>
                  Optional offer · from our financing partner
                </div>

                <div style={{
                  background: 'white',
                  border: '1px solid #e8e3dc',
                  borderRadius: 10,
                  overflow: 'hidden',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
                }}>
                  {/* Header — peach */}
                  <div style={{
                    background: '#FFF1E5',
                    padding: '18px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 14,
                  }}>
                    <div style={{
                      width: 44, height: 44, borderRadius: 22,
                      background: '#D17B3F',     // burnt-orange — distinct from Omega's vibrant orange
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      flexShrink: 0,
                    }}>
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="2" y="5" width="20" height="14" rx="2" />
                        <line x1="2" y1="10" x2="22" y2="10" />
                      </svg>
                    </div>
                    <div>
                      <div style={{ fontSize: 17, fontWeight: 800, color: '#7A3F12', lineHeight: 1.2 }}>
                        Need Flexible Payments?
                      </div>
                      <div style={{ fontSize: 13, color: '#A06633', marginTop: 2 }}>
                        Financing offered by Acorn Finance, our partner
                      </div>
                    </div>
                  </div>

                  {/* Body */}
                  <div style={{ padding: 20 }}>
                    {/* Two stat cards */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 18 }}>
                      <div style={{
                        background: '#FAF8F5',
                        borderRadius: 10,
                        padding: '16px 12px',
                        textAlign: 'center',
                      }}>
                        <div style={{ fontSize: 11, color: '#8a7e6e', textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 600 }}>
                          Starting at
                        </div>
                        <div style={{ fontSize: 26, fontWeight: 900, color: '#7A3F12', marginTop: 6, fontVariantNumeric: 'tabular-nums' }}>
                          ${monthly.toLocaleString('en-US')}
                          <span style={{ fontSize: 15, fontWeight: 600 }}>/mo</span>
                        </div>
                        <div style={{ fontSize: 11, color: '#999', marginTop: 4 }}>
                          estimated over 84 months
                        </div>
                      </div>
                      <div style={{
                        background: '#FAF8F5',
                        borderRadius: 10,
                        padding: '16px 12px',
                        textAlign: 'center',
                      }}>
                        <div style={{ fontSize: 11, color: '#8a7e6e', textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 600 }}>
                          Check your rate
                        </div>
                        <div style={{ fontSize: 26, fontWeight: 900, color: '#7A3F12', marginTop: 6 }}>
                          Free
                        </div>
                        <div style={{ fontSize: 11, color: '#999', marginTop: 4 }}>
                          won't affect your credit
                        </div>
                      </div>
                    </div>

                    {/* Bullets */}
                    <div style={{ marginBottom: 18 }}>
                      {[
                        'Quick 100% online approval',
                        'No impact to your credit score when checking',
                        'Start your project without paying the full amount upfront',
                      ].map((line) => (
                        <div key={line} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 0' }}>
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#D17B3F" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                            <circle cx="12" cy="12" r="10" />
                            <polyline points="9 12 11 14 15 10" />
                          </svg>
                          <span style={{ fontSize: 13.5, color: '#333' }}>{line}</span>
                        </div>
                      ))}
                    </div>

                    {/* CTA button — burnt-orange */}
                    <a
                      href={acornUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        width: '100%',
                        padding: '14px 20px',
                        borderRadius: 10,
                        background: '#D17B3F',
                        color: 'white',
                        fontWeight: 700,
                        fontSize: 15,
                        textDecoration: 'none',
                        boxSizing: 'border-box',
                      }}
                    >
                      See my financing options
                      <span style={{ fontSize: 18, lineHeight: 1 }}>→</span>
                    </a>

                    {/* Footer */}
                    <div style={{ marginTop: 14, textAlign: 'center', fontSize: 11, color: '#999' }}>
                      Powered by Acorn Finance
                    </div>
                  </div>
                </div>

                {/* Third-party disclaimer below the card */}
                <div style={{
                  marginTop: 12,
                  fontSize: 11,
                  color: '#7a7a76',
                  lineHeight: 1.5,
                  textAlign: 'center',
                  padding: '0 8px',
                }}>
                  Financing is an optional service provided by <strong>Acorn Finance</strong>, an independent lender — not Omega Development.
                  Rate and approval are determined by Acorn after the customer applies.
                </div>
              </div>
            );
          })()}

          {/* ─── Signature flow — initials + disclaimers + signature ─── */}
          <SignatureFlow
            estimateId={estimate.id}
            customerName={job?.client_name}
            companyPhone={company?.phone}
            disclaimers={estimate.disclaimers || DEFAULT_ESTIMATE_DISCLAIMERS}
            existingSignature={
              estimate.signature_png
                ? {
                    png:       estimate.signature_png,
                    name:      estimate.signed_by,
                    at:        estimate.signed_at,
                    date:      estimate.signed_date,
                    ip:        estimate.signed_ip,
                    initials:  estimate.initials_png,
                  }
                : null
            }
          />

          <div style={{ marginTop: 28, paddingTop: 16, borderTop: '1px solid #eee', fontSize: 11, color: '#888', textAlign: 'center' }}>
            Questions? Reply to this email or call {company?.phone || ''}.
          </div>
        </div>
      </div>

      <style>{`
        @media print {
          body { background: white !important; }
          .no-print { display: none !important; }
        }
      `}</style>
      {viewer !== null && photoList[viewer] && (
        <ImageLightbox
          images={photoList.map((p) => ({ url: p.url, kind: 'image', caption: p.caption || p.where || '', sub: p.caption ? p.where : '' }))}
          index={viewer}
          onIndexChange={setViewer}
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  );
}


function Kicker({ children }) {
  return <div style={{ fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: '#6b6b6b', fontWeight: 700 }}>{children}</div>;
}

// Tiny markdown-ish renderer used by the disclaimers block. Handles
// **bold**, ***bold-italic***, paragraph breaks (blank lines), and
// horizontal rules (---). Anything else is passed through as plain
// text. Defensive for any input — the disclaimers come from the
// editor in EstimateBuilder so we have to assume they may not be
// well-formed markdown.
function renderDisclaimers(text) {
  if (!text) return null;
  const blocks = String(text).split(/\n\s*\n/);
  return blocks.map((block, bi) => {
    const trimmed = block.trim();
    if (!trimmed) return null;
    if (/^-{3,}$/.test(trimmed)) {
      return <hr key={bi} style={{ border: 0, borderTop: '1px solid #ddd', margin: '16px 0' }} />;
    }
    return (
      <p key={bi} style={{ fontSize: 12, color: '#333', lineHeight: 1.55, margin: '0 0 12px', whiteSpace: 'pre-line' }}>
        {renderInlineBold(trimmed)}
      </p>
    );
  });
}

function renderInlineBold(line) {
  // Splits on ***x*** (bold-italic) and **x** (bold) without altering
  // the rest of the text.
  const parts = [];
  let remaining = line;
  let key = 0;
  while (remaining.length > 0) {
    const boldItalic = remaining.match(/^\*\*\*([^*]+?)\*\*\*/);
    const bold       = !boldItalic && remaining.match(/^\*\*([^*]+?)\*\*/);
    if (boldItalic) {
      parts.push(
        <strong key={key++} style={{ fontStyle: 'italic', color: '#2C2C2A' }}>{boldItalic[1]}</strong>
      );
      remaining = remaining.slice(boldItalic[0].length);
      continue;
    }
    if (bold) {
      parts.push(
        <strong key={key++} style={{ color: '#2C2C2A' }}>{bold[1]}</strong>
      );
      remaining = remaining.slice(bold[0].length);
      continue;
    }
    // Eat plain text up to the next `**` or end of string
    const next = remaining.indexOf('**');
    if (next === -1) {
      parts.push(remaining);
      break;
    }
    parts.push(remaining.slice(0, next));
    remaining = remaining.slice(next);
  }
  return parts;
}

function Block({ title, lines }) {
  return (
    <div style={{ background: '#fafafa', border: '1px solid #eee', borderRadius: 6, padding: 14 }}>
      <Kicker>{title}</Kicker>
      <div style={{ fontSize: 13, lineHeight: 1.6, marginTop: 8 }}>
        {lines && lines.length
          ? lines.map((l, i) => <div key={i}>{l}</div>)
          : '—'}
      </div>
    </div>
  );
}
