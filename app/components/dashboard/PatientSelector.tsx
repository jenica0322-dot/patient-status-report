// app/components/dashboard/PatientSelector.tsx
// Embedded 利用者選択 (user/patient selection) for the Status Input screen.
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  PersonCircle,
  CheckCircleFill,
  ChevronDown,
  Search,
} from "react-bootstrap-icons";
import styles from "@/app/styles/PatientSelector.module.css";
import { usePatient } from "@/app/context/PatientContext";
import { fetchPatients, fetchPatientAreas, Patient, PatientArea } from "@/app/lib/statusApi";
import { normalizeVoiceText, normalizeSpokenDigits } from "@/app/lib/voiceText";
import { withSama } from "@/app/lib/honorific";

const PAGE_SIZE = 30;
// Voice matching fetches its own candidate pages separately from the visible list
// (PAGE_SIZE above), using the largest page size the server allows (see parsePaging's
// clamp to 100) so the same ~600-candidate ceiling is covered in far fewer round trips.
const VOICE_MATCH_PAGE_SIZE = 100;
const VOICE_MATCH_MAX_PAGES = 6;

function scorePatientMatch(patient: Patient, spoken: string) {
  const normalizedSpoken = normalizeVoiceText(spoken);
  // Digit-only reading of the spoken text — handles "まる"/"れい" for 0 and
  // kanji-numeral transcription of slow digit-by-digit ID reading. Only ever
  // compared against the numeric patId/internalId, never against names.
  const digitSpoken = normalizeSpokenDigits(spoken);
  if (!normalizedSpoken && !digitSpoken) return -1;

  const patId = normalizeVoiceText(String(patient.pat_id ?? ""));
  const internalId = normalizeVoiceText(String(patient.id));
  const name = normalizeVoiceText(patient.name ?? "");
  const customerName = normalizeVoiceText(patient.customer_name ?? "");
  const customerKana = normalizeVoiceText(patient.customer_kana ?? "");
  const names = [name, customerName, customerKana].filter(Boolean);

  if (patId && (normalizedSpoken === patId || (digitSpoken && digitSpoken === patId))) return 140;
  if (internalId && (normalizedSpoken === internalId || (digitSpoken && digitSpoken === internalId))) return 130;
  if (names.some((n) => n === normalizedSpoken)) return 120;
  if (patId && (patId.includes(normalizedSpoken) || (digitSpoken && patId.includes(digitSpoken)))) return 95;
  if (internalId && (internalId.includes(normalizedSpoken) || (digitSpoken && internalId.includes(digitSpoken)))) return 90;
  if (names.some((n) => n.startsWith(normalizedSpoken))) return 85;
  if (names.some((n) => n.includes(normalizedSpoken))) return 75;

  return -1;
}

function findBestPatientMatchWithScore(patients: Patient[], spoken: string) {
  let best: { patient: Patient; score: number } | null = null;
  for (const patient of patients) {
    const score = scorePatientMatch(patient, spoken);
    if (score < 0) continue;
    if (!best || score > best.score) {
      best = { patient, score };
    }
  }
  return best;
}

type PatientSelectorProps = {
  externalVoiceText?: string;
  externalVoiceRequestId?: number;
  onExternalVoiceResult?: (result: { matched: boolean; message: string; patient?: Patient }) => void;
  // Called just before a patient picked by hand from the list is selected
  // (not for voice-search matches).
  onManualSelect?: (patient: Patient) => void;
  locked?: boolean;
};

export default function PatientSelector({
  externalVoiceText,
  externalVoiceRequestId,
  onExternalVoiceResult,
  onManualSelect,
  locked = false,
}: PatientSelectorProps) {
  const { selectedPatient, selectPatient } = usePatient();

  const [open, setOpen] = useState(false);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [areas, setAreas] = useState<PatientArea[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [areaFilter, setAreaFilter] = useState("");
  const [voiceStatus, setVoiceStatus] = useState("");
  const [areaMenuOpen, setAreaMenuOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const areaMenuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    const t = setTimeout(() => setQuery(queryInput.trim()), 300);
    return () => clearTimeout(t);
  }, [queryInput]);

  useEffect(() => {
    if (!open) setAreaMenuOpen(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    fetchPatientAreas()
      .then(setAreas)
      .catch((e) => console.error(e));
  }, [open]);

  const loadPage = useCallback(
    async (nextPage: number, append: boolean) => {
      if (append && loadingMoreRef.current) return;
      if (append) loadingMoreRef.current = true;
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const data = await fetchPatients({
          page: nextPage,
          limit: PAGE_SIZE,
          q: query || undefined,
          belong_area: areaFilter || undefined,
        });
        setPatients((prev) => (append ? [...prev, ...data.items] : data.items));
        setPage(data.page);
        setHasMore(data.hasMore);
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
        setLoadingMore(false);
        loadingMoreRef.current = false;
      }
    },
    [query, areaFilter]
  );

  useEffect(() => {
    if (!open) return;
    setPatients([]);
    setPage(1);
    setHasMore(false);
    loadPage(1, false);
  }, [open, loadPage]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  useEffect(() => {
    if (!open || !listSentinelRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (!hasMore || loading || loadingMore) return;
        void loadPage(page + 1, true);
      },
      {
        root: listRef.current,
        rootMargin: "120px 0px",
        threshold: 0,
      }
    );
    observer.observe(listSentinelRef.current);
    return () => observer.disconnect();
  }, [open, hasMore, loading, loadingMore, loadPage, page]);

  const handleSelect = (p: Patient) => {
    selectPatient(p);
    setOpen(false);
    setVoiceStatus(`${withSama(p.name)} を選択しました`);
    onExternalVoiceResult?.({ matched: true, message: `${withSama(p.name)} を選択しました`, patient: p });
  };

  const trySelectByVoiceText = async (spokenRaw: string) => {
    const spoken = spokenRaw.trim();
    if (!spoken) {
      const message = "音声を認識できませんでした";
      setVoiceStatus(message);
      onExternalVoiceResult?.({ matched: false, message });
      return;
    }

    setQueryInput(spoken);
    setVoiceStatus(`音声: ${spoken} / 検索中...`);

    try {
      const candidateMap = new Map<number, Patient>(patients.map((p) => [p.id, p]));

      const collectCandidates = async (q?: string) => {
        // Page 1 stays a solo round trip so the common case — an exact match right
        // away — returns as fast as before, without paying for any of the later pages.
        const first = await fetchPatients({
          page: 1,
          limit: VOICE_MATCH_PAGE_SIZE,
          q,
          belong_area: areaFilter || undefined,
        });
        for (const patient of first.items) candidateMap.set(patient.id, patient);
        const firstScored = findBestPatientMatchWithScore(Array.from(candidateMap.values()), spoken);
        if (firstScored && firstScored.score >= 120) return firstScored;

        // Only reached when nothing matched yet (typos, poor recognition, patient
        // not in the first page) — this used to page through sequentially, one
        // network round trip at a time, which is what made a bad/no match take so
        // long. Fetching the rest of the (still capped) candidate set in parallel —
        // and skipping the redundant COUNT(*) on each, since the page count is
        // already known from page 1 — collapses that into roughly one extra
        // round-trip's worth of wall-clock time.
        if (first.hasMore) {
          const totalPages = Math.min(
            VOICE_MATCH_MAX_PAGES,
            Math.ceil((first.total ?? 0) / VOICE_MATCH_PAGE_SIZE)
          );
          const remainingPages = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
          if (remainingPages.length) {
            const results = await Promise.all(
              remainingPages.map((p) =>
                fetchPatients({
                  page: p,
                  limit: VOICE_MATCH_PAGE_SIZE,
                  q,
                  belong_area: areaFilter || undefined,
                  count: false,
                })
              )
            );
            for (const result of results) {
              for (const patient of result.items) candidateMap.set(patient.id, patient);
            }
          }
        }
        return findBestPatientMatchWithScore(Array.from(candidateMap.values()), spoken);
      };

      let bestMatch = await collectCandidates(spoken);
      if (!bestMatch) {
        setVoiceStatus(`音声: ${spoken} / 全利用者を検索中...`);
        bestMatch = await collectCandidates(undefined);
      }

      if (bestMatch?.patient) {
        handleSelect(bestMatch.patient);
      } else {
        const message = "一致する利用者が見つかりませんでした";
        setVoiceStatus(message);
        onExternalVoiceResult?.({ matched: false, message });
      }
    } catch (e) {
      console.error(e);
      const message = "音声検索に失敗しました";
      setVoiceStatus(message);
      onExternalVoiceResult?.({ matched: false, message });
    }
  };

  useEffect(() => {
    if (!externalVoiceRequestId || !externalVoiceText) return;
    void trySelectByVoiceText(externalVoiceText);
  }, [externalVoiceRequestId, externalVoiceText]);

  useEffect(() => {
    if (locked) setOpen(false);
  }, [locked]);

  useEffect(() => {
    if (!areaMenuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (areaMenuRef.current && !areaMenuRef.current.contains(e.target as Node)) {
        setAreaMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [areaMenuOpen]);

  const selectedAreaLabel = areaFilter
    ? (() => {
        const a = areas.find((x) => x.code === areaFilter);
        return a ? `${a.code} — ${a.name}` : areaFilter;
      })()
    : "すべてのエリア";

  return (
    // data-patient-list-open: lets Status Input give the open list the panel
    // to itself (it hides the choice card underneath meanwhile).
    <div className={styles.wrapper} ref={containerRef} data-patient-list-open={open && !locked ? "true" : undefined}>
      <label className={styles.label}>対象利用者</label>
      <button
        type="button"
        className={`${styles.trigger} ${locked ? styles.triggerLocked : ""}`}
        onClick={() => !locked && setOpen((v) => !v)}
        disabled={locked}
        title={locked ? "対象フィールドを「利用者選択」にすると変更できます" : undefined}
      >
        <PersonCircle size={15} />
        <span className={styles.triggerText}>
          {selectedPatient ? withSama(selectedPatient.name) : "利用者を選択してください"}
        </span>
        <ChevronDown size={14} className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} />
      </button>

      {open && !locked && (
        <div className={styles.panel}>
          <div className={styles.filters}>
            <div className={styles.searchBox}>
              <Search size={14} />
              <input
                autoFocus
                placeholder="ひらがな・pat_id で検索"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
              />
            </div>
            <div className={styles.areaDropdown} ref={areaMenuRef}>
              <button
                type="button"
                className={`${styles.areaTrigger} ${areaMenuOpen ? styles.areaTriggerOpen : ""}`}
                onClick={() => setAreaMenuOpen((v) => !v)}
              >
                <span className={styles.areaTriggerText}>{selectedAreaLabel}</span>
                <ChevronDown
                  size={12}
                  className={`${styles.areaChevron} ${areaMenuOpen ? styles.areaChevronOpen : ""}`}
                />
              </button>
              {areaMenuOpen && (
                <div className={styles.areaMenu}>
                  <button
                    type="button"
                    className={`${styles.areaOption} ${areaFilter === "" ? styles.areaOptionActive : ""}`}
                    onClick={() => {
                      setAreaFilter("");
                      setAreaMenuOpen(false);
                    }}
                  >
                    すべてのエリア
                  </button>
                  {areas.map((a) => (
                    <button
                      key={a.code}
                      type="button"
                      className={`${styles.areaOption} ${
                        areaFilter === a.code ? styles.areaOptionActive : ""
                      }`}
                      onClick={() => {
                        setAreaFilter(a.code);
                        setAreaMenuOpen(false);
                      }}
                    >
                      {a.code} — {a.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {!!voiceStatus && <div className={styles.voiceStatus}>{voiceStatus}</div>}

          <div className={styles.list} ref={listRef}>
            {loading ? (
              <div className={styles.centerMsg}>読み込み中…</div>
            ) : patients.length === 0 ? (
              <div className={styles.centerMsg}>該当する利用者がいません</div>
            ) : (
              <>
                {patients.map((p) => {
                  const isSelected = selectedPatient?.id === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`${styles.item} ${isSelected ? styles.itemSelected : ""}`}
                      onClick={() => {
                        onManualSelect?.(p);
                        handleSelect(p);
                      }}
                    >
                      <span className={styles.itemName}>{withSama(p.name)}</span>
                      <span className={styles.itemMeta}>
                        pat_id {p.pat_id ?? p.id}
                        {p.belong_area_name ? ` ・ ${p.belong_area_name}` : ""}
                      </span>
                      {isSelected && <CheckCircleFill size={14} className={styles.itemCheck} />}
                    </button>
                  );
                })}
                <div ref={listSentinelRef} className={styles.listSentinel} aria-hidden="true" />
                {hasMore && (
                  <button
                    type="button"
                    className={styles.loadMore}
                    onClick={() => loadPage(page + 1, true)}
                    disabled={loadingMore}
                  >
                    {loadingMore ? "読み込み中…" : "さらに読み込む"}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
