// app/registerfield/PatientQRCodes.tsx
// マスター → 利用者QRコード tab: every listed patient is shown with a QR code
// whose content is the bare pat_id. That is the format Status Input's QR scan
// reads first (parseTargetUserId → digits-only payload), so a printed code
// selects the same patient there. Checkboxes only choose what to print.
// Only customers with corporation_flag = 0 and a tbl_delivery_Plan row from
// 2026-11-01 up to now are listed (qrTargets → filtered server-side).
//
// Print settings (title, QR codes per page, columns, QR size, ID display) apply
// to both the on-screen preview and the printed sheet. QR codes are SVG, so they
// stay sharp at any size; the size used is capped to what fits one A4 column, so
// the preview never shows a size the print can't reproduce.
"use client";

import { useEffect, useState, type CSSProperties } from "react";
import QRCode from "qrcode";
import { Card, Form, Button, Spinner, Alert, InputGroup } from "react-bootstrap";
import { Search, Printer, Download, CheckCircleFill, Circle } from "react-bootstrap-icons";
import { fetchPatients, fetchPatientAreas, Patient, PatientArea } from "@/app/lib/statusApi";
import styles from "@/app/styles/PatientQRCodes.module.css";
import { withSama } from "@/app/lib/honorific";

const PAGE_SIZE = 30;
const PNG_SIZE = 512; // PNG download resolution
const QR_MIN = 50;
const QR_MAX = 180;
const QR_DEFAULT = 150;
const COLUMN_OPTIONS = [1, 2, 3, 4, 5];
const PER_PAGE_OPTIONS = [1, 2, 4, 6, 8, 9, 12, 15, 16, 20, 24, 30];
const SETTINGS_KEY = "patientQrPrintSettings";

// Print sheet geometry (CSS px = 1/96 in, same unit as the preview).
// A4 portrait 210mm minus 12mm margins each side = 186mm.
const PRINT_CONTENT_WIDTH = Math.floor((186 / 25.4) * 96);
const PRINT_GAP = 16;
const PRINT_CARD_PAD = 12;

/** Largest QR (px) one print column can hold with the given column count. */
const printFit = (cols: number) =>
  Math.floor((PRINT_CONTENT_WIDTH - PRINT_GAP * (cols - 1)) / cols - PRINT_CARD_PAD * 2 - 2);

type QrEntry = { patId: string; name: string; kana: string; svgUrl: string | null };

type PrintSettings = {
  header: string;
  perPage: number | "auto";
  columns: number;
  qrSize: number;
  showId: boolean;
};

const DEFAULT_SETTINGS: PrintSettings = { header: "", perPage: "auto", columns: 3, qrSize: QR_DEFAULT, showId: true };

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

const loadSettings = (): PrintSettings => {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
    if (!raw || typeof raw !== "object") return DEFAULT_SETTINGS;
    return {
      header: typeof raw.header === "string" ? raw.header : "",
      perPage: PER_PAGE_OPTIONS.includes(raw.perPage) ? raw.perPage : "auto",
      columns: COLUMN_OPTIONS.includes(raw.columns) ? raw.columns : DEFAULT_SETTINGS.columns,
      qrSize: Number.isFinite(raw.qrSize) ? clamp(Math.round(raw.qrSize), QR_MIN, QR_MAX) : QR_DEFAULT,
      showId: typeof raw.showId === "boolean" ? raw.showId : true,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
};

const patIdOf = (p: Patient) => (p.pat_id != null && String(p.pat_id).trim() ? String(p.pat_id).trim() : null);

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const toEntry = async (p: Patient): Promise<QrEntry | null> => {
  const patId = patIdOf(p);
  if (!patId) return null;
  const name = p.customer_name || p.name || "";
  const kana = p.customer_kana || "";
  try {
    const svg = await QRCode.toString(patId, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
    return { patId, name, kana, svgUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` };
  } catch (e) {
    console.error(e);
    return { patId, name, kana, svgUrl: null };
  }
};

const chunk = <T,>(list: T[], size: number) => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

export default function PatientQRCodes() {
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [area, setArea] = useState("");
  const [areas, setAreas] = useState<PatientArea[]>([]);
  const [page, setPage] = useState(1);
  const [entries, setEntries] = useState<QrEntry[]>([]);
  const [noIdCount, setNoIdCount] = useState(0);
  const [total, setTotal] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Picked for printing, keyed by pat_id. Kept across pages / searches, in pick order.
  const [toPrint, setToPrint] = useState<Map<string, QrEntry>>(new Map());
  const [settings, setSettings] = useState<PrintSettings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  // Restore the last print settings (client only, after hydration).
  useEffect(() => {
    setSettings(loadSettings());
    setSettingsLoaded(true);
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      /* storage unavailable — settings just won't persist */
    }
  }, [settings, settingsLoaded]);

  const update = <K extends keyof PrintSettings>(key: K, value: PrintSettings[K]) =>
    setSettings((s) => ({ ...s, [key]: value }));

  useEffect(() => {
    fetchPatientAreas().then(setAreas).catch(() => setAreas([]));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchPatients({ page, limit: PAGE_SIZE, q: appliedQuery || undefined, belong_area: area || undefined, qrTargets: true })
      .then(async (res) => {
        const built = (await Promise.all(res.items.map(toEntry))).filter((e): e is QrEntry => e !== null);
        if (cancelled) return;
        setEntries(built);
        setNoIdCount(res.items.length - built.length);
        setTotal(res.total);
        setHasMore(res.hasMore);
      })
      .catch((e) => {
        console.error(e);
        if (!cancelled) setError("利用者一覧の取得に失敗しました");
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [page, appliedQuery, area]);

  // Size actually drawn, on screen and on paper: the slider value, unless it
  // doesn't fit one print column at the chosen column count.
  const fitMax = printFit(settings.columns);
  const effectiveSize = Math.min(settings.qrSize, fitMax);
  const sizeCapped = effectiveSize < settings.qrSize;

  const toggle = (q: QrEntry) =>
    setToPrint((prev) => {
      const next = new Map(prev);
      if (next.has(q.patId)) next.delete(q.patId);
      else next.set(q.patId, q);
      return next;
    });

  const printable = entries.filter((q) => q.svgUrl);
  const allSelected =
    printable.length > 0 && printable.every((q) => toPrint.has(q.patId)) && (total == null || toPrint.size >= total);

  // 全選択 selects every patient matching the current search / area (all pages);
  // 全解除 clears the whole selection.
  const toggleAll = async () => {
    if (allSelected) {
      setToPrint(new Map());
      return;
    }
    setSelectingAll(true);
    try {
      const all: QrEntry[] = [];
      for (let p = 1; ; p++) {
        const res = await fetchPatients({
          page: p,
          limit: 100,
          q: appliedQuery || undefined,
          belong_area: area || undefined,
          qrTargets: true,
          count: false,
        });
        const built = (await Promise.all(res.items.map(toEntry))).filter((e): e is QrEntry => e !== null && !!e.svgUrl);
        all.push(...built);
        if (!res.hasMore || res.items.length === 0) break;
      }
      setToPrint((prev) => {
        const next = new Map(prev);
        for (const q of all) if (!next.has(q.patId)) next.set(q.patId, q);
        return next;
      });
    } catch (e) {
      console.error(e);
      setError("全選択に失敗しました");
    } finally {
      setSelectingAll(false);
    }
  };

  const download = async (q: QrEntry) => {
    try {
      const dataUrl = await QRCode.toDataURL(q.patId, { width: PNG_SIZE, margin: 2, errorCorrectionLevel: "M" });
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `QR_${q.patId}.png`;
      a.click();
    } catch (e) {
      console.error(e);
      setError("PNGの作成に失敗しました");
    }
  };

  const print = () => {
    const list = [...toPrint.values()].filter((q) => q.svgUrl);
    if (list.length === 0) return;
    const w = window.open("", "_blank");
    if (!w) {
      setError("印刷ウィンドウを開けませんでした（ポップアップを許可してください）");
      return;
    }
    const { header, perPage, columns, showId } = settings;
    const size = effectiveSize;
    const card = (q: QrEntry) =>
      `<div class="card"><div class="name">${escapeHtml(withSama(q.name))}</div>${
        showId ? `<div class="id">ID: ${escapeHtml(q.patId)}</div>` : ""
      }<img src="${q.svgUrl}" width="${size}" height="${size}" alt="" /></div>`;
    const headerHtml = header.trim() ? `<h1>${escapeHtml(header.trim())}</h1>` : "";
    const pages = perPage === "auto" ? [list] : chunk(list, perPage);
    const body = pages
      .map((cards) => `<section class="page">${headerHtml}<div class="grid">${cards.map(card).join("")}</div></section>`)
      .join("");
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${
      escapeHtml(header.trim()) || "利用者QRコード"
    }</title><style>
      @page{size:A4 portrait;margin:12mm}
      *{box-sizing:border-box}
      body{font-family:sans-serif;margin:0;width:${PRINT_CONTENT_WIDTH}px}
      h1{font-size:16pt;margin:0 0 4mm}
      .page{break-after:page}
      .page:last-child{break-after:auto}
      .grid{display:grid;grid-template-columns:repeat(${columns},minmax(0,1fr));gap:${PRINT_GAP}px}
      .card{border:1px dashed #999;padding:${PRINT_CARD_PAD}px;text-align:center;break-inside:avoid;display:flex;flex-direction:column;align-items:center}
      .card img{display:block;width:${size}px;height:${size}px;margin-top:2mm}
      .name{font-size:13pt;font-weight:bold;word-break:break-all}
      .id{font-size:11pt;color:#333}
    </style></head><body>${body}
    <script>window.onload=function(){window.print();}</script></body></html>`);
    w.document.close();
  };

  const totalPages = total != null ? Math.max(1, Math.ceil(total / PAGE_SIZE)) : null;

  const gridVars = {
    "--qr-cols": settings.columns,
    "--qr-cols-md": Math.min(settings.columns, 3),
    "--qr-cols-sm": Math.min(settings.columns, 2),
  } as CSSProperties;

  return (
    <Card>
      <Card.Body>
      {error && (
        <Alert variant="danger" dismissible onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      {/* Search / area filter */}
      <div className="d-flex flex-wrap gap-2 mb-3 align-items-center">
        <Form
          className="d-flex"
          style={{ flex: "1 1 240px" }}
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            setAppliedQuery(query.trim());
          }}
        >
          <InputGroup>
            <Form.Control placeholder="氏名・カナ・IDで検索" value={query} onChange={(e) => setQuery(e.target.value)} />
            <Button type="submit" variant="outline-primary" aria-label="検索">
              <Search />
            </Button>
          </InputGroup>
        </Form>
        {areas.length > 0 && (
          <Form.Select
            style={{ flex: "0 1 200px" }}
            value={area}
            onChange={(e) => {
              setPage(1);
              setArea(e.target.value);
            }}
          >
            <option value="">全エリア</option>
            {areas.map((a) => (
              <option key={a.code} value={a.code}>
                {a.name}
              </option>
            ))}
          </Form.Select>
        )}
        <Button className="ms-auto" variant="primary" disabled={toPrint.size === 0} onClick={print}>
          <Printer className="me-1" />
          印刷（{toPrint.size}件）
        </Button>
      </div>

      {/* Print settings */}
      <div className={styles.settings}>
        <Form.Group controlId="qr-print-header">
          <Form.Label className="fw-bold">印刷タイトル（任意）</Form.Label>
          <InputGroup>
            <InputGroup.Text>Aa</InputGroup.Text>
            <Form.Control
              placeholder="例：利用者一覧"
              value={settings.header}
              onChange={(e) => update("header", e.target.value)}
            />
          </InputGroup>
        </Form.Group>
        <Form.Group controlId="qr-per-page">
          <Form.Label className="fw-bold">1ページのQR数</Form.Label>
          <Form.Select
            value={String(settings.perPage)}
            onChange={(e) => update("perPage", e.target.value === "auto" ? "auto" : Number(e.target.value))}
          >
            <option value="auto">自動</option>
            {PER_PAGE_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}件
              </option>
            ))}
          </Form.Select>
        </Form.Group>
        <Form.Group controlId="qr-columns">
          <Form.Label className="fw-bold">列数</Form.Label>
          <Form.Select value={settings.columns} onChange={(e) => update("columns", Number(e.target.value))}>
            {COLUMN_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}列
              </option>
            ))}
          </Form.Select>
        </Form.Group>
        <Form.Group controlId="qr-size" className={styles.sizeBox}>
          <Form.Label className="fw-bold mb-1">
            QRコードサイズ: {settings.qrSize} px（最大: {QR_MAX} px）
          </Form.Label>
          <Form.Range
            min={QR_MIN}
            max={QR_MAX}
            step={1}
            value={settings.qrSize}
            onChange={(e) => update("qrSize", clamp(Number(e.target.value), QR_MIN, QR_MAX))}
          />
          {sizeCapped && (
            <Form.Text className="text-warning-emphasis">
              {settings.columns}列では {fitMax} px で表示・印刷されます
            </Form.Text>
          )}
        </Form.Group>
      </div>

      {/* Selection / display toggles */}
      <div className={styles.toolbar}>
        <div className="d-flex align-items-center gap-2">
          <Form.Check
            type="switch"
            id="qr-select-all"
            label="全選択 / 全解除"
            checked={allSelected}
            disabled={loading || selectingAll || (printable.length === 0 && toPrint.size === 0)}
            onChange={toggleAll}
          />
          {selectingAll && <Spinner animation="border" size="sm" />}
        </div>
        <Form.Check
          type="switch"
          id="qr-show-id"
          label="ID表示"
          checked={settings.showId}
          onChange={(e) => update("showId", e.target.checked)}
        />
        <span className={`${styles.count} text-muted`}>
          {toPrint.size}件選択中{total != null ? `（全${total}件）` : ""}
        </span>
      </div>

      {/* Preview */}
      <div className="pt-3">
        {loading ? (
          <div className="text-center py-5">
            <Spinner animation="border" />
          </div>
        ) : entries.length === 0 ? (
          <p className="text-muted text-center py-5 mb-0">
            {noIdCount > 0 ? "このページの利用者にはIDがありません" : "該当する利用者がいません"}
          </p>
        ) : (
          <div className={styles.grid} style={gridVars}>
            {entries.map((q) => {
              const checked = toPrint.has(q.patId);
              return (
                <div
                  key={q.patId}
                  className={`${styles.card} ${checked ? styles.selected : ""} ${q.svgUrl ? "" : styles.disabled}`}
                  onClick={() => q.svgUrl && toggle(q)}
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`${withSama(q.name)}を印刷対象にする`}
                  tabIndex={q.svgUrl ? 0 : -1}
                  onKeyDown={(e) => {
                    if ((e.key === " " || e.key === "Enter") && q.svgUrl) {
                      e.preventDefault();
                      toggle(q);
                    }
                  }}
                >
                  <span className={styles.check} aria-hidden>
                    {checked ? (
                      <CheckCircleFill size={26} className="text-primary" />
                    ) : (
                      <Circle size={26} className="text-secondary" />
                    )}
                  </span>
                  <Button
                    size="sm"
                    variant="link"
                    className={`${styles.download} p-0`}
                    disabled={!q.svgUrl}
                    title="PNGで保存"
                    aria-label="PNGで保存"
                    onClick={(e) => {
                      e.stopPropagation();
                      download(q);
                    }}
                  >
                    <Download />
                  </Button>
                  <div className={styles.name}>{withSama(q.name)}</div>
                  {q.kana && <div className="small text-muted text-break">{q.kana}</div>}
                  {settings.showId && <div className="small text-muted">ID: {q.patId}</div>}
                  {q.svgUrl ? (
                    <img
                      className={styles.qr}
                      src={q.svgUrl}
                      alt={`QR ${q.patId}`}
                      width={effectiveSize}
                      height={effectiveSize}
                      style={{ width: effectiveSize }}
                    />
                  ) : (
                    <div className="text-danger small d-flex align-items-center justify-content-center" style={{ height: effectiveSize }}>
                      生成失敗
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {!loading && noIdCount > 0 && entries.length > 0 && (
          <p className="small text-muted text-center mt-2 mb-0">IDのない利用者 {noIdCount}件 は表示していません</p>
        )}

        <div className="d-flex justify-content-between align-items-center mt-3">
          <Button size="sm" variant="outline-secondary" disabled={page <= 1 || loading} onClick={() => setPage((n) => n - 1)}>
            前へ
          </Button>
          <span className="small text-muted">
            {page}
            {totalPages != null ? ` / ${totalPages}` : ""} ページ{total != null ? `（${total}件）` : ""}
          </span>
          <Button size="sm" variant="outline-secondary" disabled={!hasMore || loading} onClick={() => setPage((n) => n + 1)}>
            次へ
          </Button>
        </div>
      </div>
      </Card.Body>
    </Card>
  );
}
