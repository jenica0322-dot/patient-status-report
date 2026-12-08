// app/components/dashboard/StatusMatcher.tsx
"use client";

import { useState, useRef, useEffect, useMemo, Fragment } from "react";
import { MicFill, StopFill, CheckCircleFill, CheckCircle, Circle, ChevronDown, ChatLeftText, CameraFill, QrCodeScan, Trash, FloppyFill, ChevronLeft, ChevronRight } from "react-bootstrap-icons";
import { Spinner } from "react-bootstrap";
import styles from "@/app/styles/StatusMatcher.module.css";
import {
  fetchStatusFields,
  saveStatusRecord,
  fetchStatusRecords,
  uploadStatusPhotos,
  StatusPhoto,
} from "@/app/lib/statusApi";
import { usePatient } from "@/app/context/PatientContext";
import { useAuth } from "@/app/context/AuthContext";
import { JaDateInput, JaMonthInput } from "@/app/components/JaDatePicker";
import PatientSelector from "@/app/components/dashboard/PatientSelector";
import PhotoLightbox from "@/app/components/dashboard/PhotoLightbox";
import CameraCapture from "@/app/components/dashboard/CameraCapture";
import QRScanner from "@/app/components/dashboard/QRScanner";
import { normalizeSpokenDigits, toHiragana } from "@/app/lib/voiceText";
import { findPatientByTargetUserId, parseTargetUserId } from "@/app/lib/qrTargetUser";
import { consumeVoiceFlowResume, markVoiceFlowResume } from "@/app/lib/voiceFlowResume";
import { withSama } from "@/app/lib/honorific";
import {
  getGroupTargetFields,
  NO_ISSUES_KEY,
  TARGET_GROUP_SCREEN_KEY,
  buildGroupTargetFields,
  choiceSpellings,
  groupAllOptions,
  setGroupTargetFields,
  LIST_SEP,
  listValues,
  type GroupOption,
  type GroupTargetField,
} from "@/app/lib/targetFields";

declare global {
  interface Window {
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
    MediaRecorder: any;
  }
}

type FieldType = "text" | "checkbox" | "preset" | "number";

type Field = {
  field_key: string;
  field_label: string;
  field_type: FieldType;
  phrases: string[];
  order_index: number;
};

type Match = { option: string; percentage: number };

const SCREENS: { key: string; label: string }[] = [
  { key: "daily_status", label: "日次記録" },
  { key: "monthly_report", label: "月次報告" },
];

function levenshteinDistance(s1: string, s2: string): number {
  s1 = s1.toLowerCase();
  s2 = s2.toLowerCase();
  const costs = new Array(s2.length + 1);
  for (let i = 0; i <= s1.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= s2.length; j++) {
      if (i === 0) costs[j] = j;
      else if (j > 0) {
        let newValue = costs[j - 1];
        if (s1.charAt(i - 1) !== s2.charAt(j - 1))
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[s2.length] = lastValue;
  }
  return costs[s2.length];
}

const normalizeJa = (t: string) =>
  t
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/[．。､,，]/g, ".")
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));

function isLikelyPatientShortcut(text: string) {
  const normalized = normalizeJa(text);
  if (!normalized) return false;
  if (/^[0-9]{2,}$/.test(normalized)) return true;
  if (/^[ぁ-んー]{2,}$/.test(normalized)) return true;
  // Catches pat_id read as kanji numerals ("一二三") or with the conventional
  // "まる"/"れい" reading of 0 — neither of which is plain [0-9] or hiragana text.
  if (normalizeSpokenDigits(text).length >= 2) return true;
  return false;
}

// True when the whole utterance is a spoken ID — digits, kanji digits, or the
// まる/れい/ぜろ reading of 0 — and nothing else (at least 2 digits).
function isSpokenIdOnly(text: string) {
  const normalized = normalizeJa(text);
  if (!normalized) return false;
  const rest = toHiragana(normalized).replace(/まる|ぜろ|れい/g, "").replace(/[0-9０-９〇零一二三四五六七八九.ー-]/g, "");
  return rest === "" && normalizeSpokenDigits(text).length >= 2;
}

// Labels like "顔色/元気", "新聞/郵便", or "体調面・一言" join two spoken concepts with
// a slash or center-dot nobody actually says aloud, and continuous recognition often
// finalizes each half separately when the speaker pauses between them — so each half
// needs to be matchable on its own. The "・" case also covers the "<base>・一言"-style
// companion text fields (食事状況・一言, 体調面・一言, 日常サポート・一言, 共有事項・内容,
// 対応方針・方針), which are otherwise unreachable since nobody speaks "・" aloud.
function fieldMatchCandidates(label: string): string[] {
  const parts = label.split(/[\/／・]/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 1 ? [label, ...parts] : [label];
}

function bestFieldMatch(utterance: string, fields: Field[]): Field | null {
  const cleaned = normalizeJa(utterance);
  if (!cleaned) return null;
  let best: { f: Field; score: number } | null = null;
  for (const f of fields) {
    for (const candidate of fieldMatchCandidates(f.field_label)) {
      const cleanedCandidate = normalizeJa(candidate);
      if (!cleanedCandidate) continue;
      let sim: number;
      if (cleaned === cleanedCandidate) {
        // A verbatim match against this exact candidate always outranks a mere
        // substring hit inside a longer, unrelated field's label. Without this,
        // saying "対応方針" — an exact split-candidate of "対応方針・方針" — would
        // tie with it merely appearing inside "次月の対応方針" and always lose to
        // whichever field happens to come first in field order.
        sim = 100;
      } else if (
        cleaned.length >= 2 &&
        (cleanedCandidate.includes(cleaned) || cleaned.includes(cleanedCandidate))
      ) {
        // Partial word/segment match against a (possibly compound) label — e.g. saying
        // only "食欲" for "食欲低下", or "元気" for the "顔色/元気" candidate above.
        // Scored below an exact match (see above) so it never wins that tie-break.
        sim = 90;
      } else {
        const dist = levenshteinDistance(cleaned, cleanedCandidate);
        const maxLen = Math.max(cleaned.length, cleanedCandidate.length);
        sim = ((maxLen - dist) / maxLen) * 100;
      }
      if (!best || sim > best.score) best = { f, score: sim };
    }
  }
  return best && best.score >= 60 ? best.f : null;
}

const AFFIRMATIVE = /^(よし|した|できた|チェック|レ|まる|○|✓|ok|オーケー)$/;
const NEGATIVE = /^(なし|しない|できていない|ばつ|×|no)$/;

// Spellings the recognizer commonly produces for a clearly spoken 「よし」/「なし」
// (kanji, katakana, stretched vowels) — folded back to the hiragana form the
// answer regexes expect.
const YOSHI_VARIANTS = /^(良し|善し|好し|吉|止し|よーし|よしっ|よっし)$/;
const NASHI_VARIANTS = /^(無し|梨|無|なーし|なしっ)$/;

// Normalizes a short spoken answer before testing it against AFFIRMATIVE /
// NEGATIVE: drops trailing punctuation the recognizer
// appends ("よし。" → "よし."), and folds katakana ("ヨシ") and the common
// kanji/stretched variants above into よし/なし. Anything else is returned
// with its katakana intact, since "チェック"/"オーケー" are matched as-is.
function normalizeAnswer(t: string): string {
  const cleaned = normalizeJa(t).replace(/[.!！?？、…]+$/g, "");
  const hira = cleaned.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  if (hira === "よし" || YOSHI_VARIANTS.test(hira)) return "よし";
  if (hira === "なし" || NASHI_VARIANTS.test(hira)) return "なし";
  return cleaned;
}

// True for an utterance that is unambiguously a checkbox yes/no answer.
function isCheckboxAnswer(t: string): boolean {
  const a = normalizeAnswer(t);
  return AFFIRMATIVE.test(a) || NEGATIVE.test(a);
}
// "写真アップロード" covers the recognizer dropping the を particle; "写真追加"
// matches the visible button label so saying what's on screen also works.
const PHOTO_UPLOAD_COMMAND = /^(写真を?アップロード|アップロード写真|写真追加|uploadphoto|photoupload)$/;
const PATIENT_SELECT_FIELD_LABEL = "利用者選択";

// Field groups where the fields represent mutually exclusive states of one
// underlying question (e.g. a meal was 完食/半分/残し — finished, half-eaten,
// or leftover — never more than one of those at once). Once any field in a
// group has been answered "true", the sequential auto-flow skips straight
// past the rest of the group instead of asking about states that no longer
// apply.
const MUTUALLY_EXCLUSIVE_FIELD_GROUPS: string[][] = [
  ["kanshoku", "hanbun", "nokoshi", "mondai_nashi"], // 完食 / 半分 / 残し / 問題なし
];

// うけとり / 食べ残し / 体調 definitions are shared with the マスター screen
// (app/lib/targetFields.ts). うけとり's choices come from its master phrases.

// 「問題なし」 on the 食べ残し picker (its own 問題なし report column): also
// records no 体調 issues and skips the 体調 step (saving is still 保存). The
// spoken form is checked before the normal choice matching, since a fuzzy
// match would otherwise land on plain 「なし」.
const NO_ISSUES_LABEL = "問題なし";
const NO_ISSUES_COMMAND = /^(問題(なし|無し|ない|ありません)|もんだい(なし|ない|ありません))\.*$/;

// The heading above each choice list is the category's マスター label
// (うけとり状況を選択 / 食べ残し状況を選択 / 体調を選択（複数選択可）).

// Target Field entries (the categories asked on this screen, in master order):
// every category from the master — うけとり, 食べ残し / 体調 (placed where
// their first column sits) and any category added in マスター — each as a
// picker (see app/lib/targetFields.ts). Other report columns stay hidden.
// (`groupRows` is a dependency only: the pickers are rebuilt from it.)
// In the order chosen in マスター (表示順) — getGroupTargetFields() is already
// sorted that way; only categories whose column exists on this screen count.
function buildPickerFields(fields: Field[], _groupRows: Field[]): (Field | GroupTargetField)[] {
  return getGroupTargetFields().filter((g) => fields.some((f) => f.field_key === g.anchorKey));
}

function groupLeafOptions(options: GroupOption[]): GroupOption[] {
  return options.flatMap((o) => (o.next ? groupLeafOptions(o.next) : [o]));
}

// Spoken "done with this field" for a `multiple` picker (体調).
const NEXT_FIELD_COMMAND = /^(次|つぎ|次へ|つぎへ|以上|いじょう|next)$/;
// 「戻る」「次へ」 said on their own: press the 戻る / 次へ buttons. Tested
// against normalizeAnswer() output with a polite ending removed.
const BACK_NAV_COMMAND = /^(戻る|もどる|戻って|もどって|戻り|もどり|back)$/;
const NEXT_NAV_COMMAND = /^(次へ|つぎへ|次|つぎ|next)$/;
// 「戻ってください」「次へお願いします」
const NAV_POLITE_ENDING = /(ください|下さい|お願いします|おねがいします|です|ます)$/;

// 「コメント」 said on its own (optionally 「コメント入力」「コメントお願いします」):
// starts comment dictation. Tested against normalizeAnswer() output.
const COMMENT_START_COMMAND = /^(コメント|こめんと|comment)を?(入力|にゅうりょく|モード|開始|かいし|お願いします|します)?$/;
// 「終了」「完了」(「コメント終了」…): ends a voice command such as comment
// dictation — never written into the comment. Outside dictation it just
// prompts the flow to announce what to answer next.
const END_COMMAND = /^((コメント|こめんと)を?)?(終了|しゅうりょう|終わり|終り|おわり|完了|かんりょう|ストップ|stop)$/;
// While dictating, 「以上」 ends it too (elsewhere 以上 means 次へ on 体調).
const COMMENT_END_COMMAND = new RegExp(`${END_COMMAND.source}|^(以上|いじょう)$`);
// 「終了です」「完了しました」 — the polite form of the same command.
const POLITE_COMMAND_ENDING = /(です|します|しました)$/;
// A sentence with 終了/完了 tacked on the end (「食欲がない、終了」): group 1
// is the comment part. Only 終了/完了 (not 終わり), and not when it reads as
// part of the sentence — after a particle (「治療が完了」) or as
// 「完了しました」 — so ordinary comment text doesn't end dictation.
const TRAILING_END_COMMAND =
  /^(.*[^がはをもにでのと、。,.，．\s])[、。,.，．\s]*(?:(?:コメント|こめんと)を?)?(?:終了|完了)(?:です)?[。.!！]*$/;

// Every choice a picker-only Target Field shows, including follow-up choices
// (体調他 → 風邪), so a spoken answer can be matched against any of them.

// Spoken text / labels compared for choice matching: punctuation and ・
// dropped, katakana folded to hiragana (フラツキ → ふらつき).
const foldChoiceText = (t: string) =>
  normalizeJa(t)
    .replace(/[.・･\/／!！?？「」]/g, "")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

// Matches a spoken answer to one of the choices shown for the active Target
// Field — exact (normalized) first, otherwise the closest choice that's still
// clearly similar. Returns null when nothing is close enough.
// Each choice is also tried under its other spellings (kana reading, common
// mis-hearings — see CHOICE_READINGS), so 「かぜ」 picks 風邪.
function matchChoice(utterance: string, choices: string[]): string | null {
  const cleaned = foldChoiceText(utterance);
  if (!cleaned) return null;
  let best: { choice: string; score: number } | null = null;
  for (const choice of choices) {
    for (const spelling of choiceSpellings(choice)) {
      const cleanedChoice = foldChoiceText(spelling);
      if (!cleanedChoice) continue;
      if (cleaned === cleanedChoice) return choice;
      const dist = levenshteinDistance(cleaned, cleanedChoice);
      const maxLen = Math.max(cleaned.length, cleanedChoice.length);
      const sim = ((maxLen - dist) / maxLen) * 100;
      if (!best || sim > best.score) best = { choice, score: sim };
    }
  }
  return best && best.score >= 60 ? best.choice : null;
}

// For a multiple-choice picker (体調): every choice named in one utterance,
// in the order spoken — "食欲低下とふらつき" → [食欲低下, ふらつき]. Labels (and
// their other spellings, e.g. かぜ for 風邪) are found as substrings first;
// parts split on と/や/、 etc. that hold none are fuzzy-matched on their own.
function matchChoicesMulti(utterance: string, choices: string[]): string[] {
  const u = foldChoiceText(utterance);
  if (!u) return [];
  const found = choices
    .flatMap((choice) => choiceSpellings(choice).map((sp) => ({ choice, k: foldChoiceText(sp) })))
    .filter(({ k }) => k && u.includes(k))
    .map(({ choice, k }) => ({ choice, k, idx: u.indexOf(k) }));
  // Drop a match that only sits inside a longer match of another choice
  // (e.g. 「体調」 inside 「体調他」).
  const kept = found.filter(
    (a) => !found.some((b) => b.choice !== a.choice && b.k.length > a.k.length && b.k.includes(a.k))
  );
  const out: string[] = [];
  for (const f of kept.sort((a, b) => a.idx - b.idx)) if (!out.includes(f.choice)) out.push(f.choice);
  // Parts that didn't contain an exact label (a misheard word, e.g. 食欲低か)
  // are fuzzy-matched on their own.
  const parts = utterance.split(/[、,，・\s]+|それと|そして|あと|と|や/).filter((x) => x.trim().length >= 2);
  for (const part of parts.length ? parts : [utterance]) {
    const fp = foldChoiceText(part);
    if (kept.some((f) => fp.includes(f.k))) continue;
    const c = matchChoice(part, choices);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// Polite endings people tack onto a spoken answer (「半分です」「ふらつきがあります」)
// — stripped before deciding whether an utterance is an answer or a sentence.
const ANSWER_ENDING = /(が|は)?(ありました|あります|あり|でした|です|ます)?[.!！?？]*$/;

// matchChoicesMulti finds a choice anywhere inside the utterance, so on its own
// it would read a comment sentence like 「今日は元気がありません」 as picking 元気.
// This only accepts the utterance when every part of it is a choice: a part
// either fuzzy-matches one choice as a whole, or is a choice label with at most
// a couple of leftover characters (particles / endings). Otherwise it's a
// sentence, and [] is returned so the caller treats it as no answer.
function matchVoiceChoicesMulti(utterance: string, choices: string[]): string[] {
  const labels = matchChoicesMulti(utterance, choices);
  if (!labels.length) return [];
  const spellings = choices.flatMap((c) => choiceSpellings(c).map(foldChoiceText)).filter(Boolean);
  const parts = utterance.split(/[、,，・\s]+|それと|そして|あと|と|や/).filter((x) => x.trim().length >= 2);
  for (const part of parts.length ? parts : [utterance]) {
    let rest = foldChoiceText(part).replace(ANSWER_ENDING, "");
    if (!rest) continue;
    const containsLabel = spellings.some((k) => rest.includes(k));
    if (containsLabel) {
      for (const k of [...spellings].sort((a, b) => b.length - a.length)) rest = rest.split(k).join("");
      if (rest.length > 2) return [];
    } else if (!matchChoice(part, choices)) {
      return [];
    }
  }
  return labels;
}

// Single-choice picker version: the whole utterance (polite ending dropped)
// must be close to one choice — a sentence never is.
function matchVoiceChoice(utterance: string, choices: string[]): string | null {
  return matchChoice(utterance, choices) ?? matchChoice(foldChoiceText(utterance).replace(ANSWER_ENDING, ""), choices);
}

// The category (うけとり / 食べ残し / 体調 / 状況 / any added in マスター) whose
// name was said — names come live from マスター (voiceNames), so renames and
// new categories are picked up without code changes. `exact`: the name said
// as is (polite ending allowed); otherwise a close mishearing also counts.
// Only whole utterances match, so a sentence mentioning a category doesn't.
function matchCategoryName(
  utterance: string,
  categories: GroupTargetField[],
  exact: boolean
): GroupTargetField | null {
  const spoken = foldChoiceText(utterance).replace(ANSWER_ENDING, "");
  if (!spoken) return null;
  let best: { c: GroupTargetField; score: number } | null = null;
  for (const c of categories) {
    for (const name of c.voiceNames) {
      const n = foldChoiceText(name);
      if (!n) continue;
      if (n === spoken) return c;
      if (exact) continue;
      const maxLen = Math.max(n.length, spoken.length);
      const sim = ((maxLen - levenshteinDistance(n, spoken)) / maxLen) * 100;
      if (!best || sim > best.score) best = { c, score: sim };
    }
  }
  return best && best.score >= 75 ? best.c : null;
}

// "ふらつき取り消し" / "ふらつき解除" — unselects the named choice(s) on a
// multiple-choice picker instead of adding them.
const MULTI_REMOVE_SUFFIX = /(を)?(取り消し|取消し?|とりけし|解除|かいじょ|キャンセル|消して|けして)$/;

function isGroupOptionSelected(option: GroupOption, values: Record<string, { value?: any; comment?: string }>): boolean {
  if (option.next) return option.next.some((n) => isGroupOptionSelected(n, values));
  // 問題なし also stores 完食 (kanshoku) behind the scenes, but on screen only
  // 「問題なし」 is shown as picked — not 「なし」 alongside it.
  if (option.key === "kanshoku" && values.mondai_nashi?.value === true) return false;
  if (!option.key) return false;
  // Several options sharing one column (multiple-choice category).
  if (option.listValue) return listValues(values[option.key]?.value).includes(option.value);
  return values[option.key]?.value === option.value;
}

// The column value after turning a shared-column option on or off.
function toggledListValue(current: unknown, label: string, on: boolean): string {
  const list = listValues(current).filter((x) => x !== label);
  if (on) list.push(label);
  return list.join(LIST_SEP);
}

function shouldSkipInAutoFlow(field: Pick<Field, "field_key" | "field_label">, values: Record<string, { value?: any; comment?: string }>) {
  // 利用者選択 exists so a patient can be picked as one of the Target Fields,
  // but the auto-flow only ever starts after a patient is already selected
  // (by QR, voice, or manual pick), so asking it again makes no sense here.
  if (field.field_label === PATIENT_SELECT_FIELD_LABEL) return true;
  const group = MUTUALLY_EXCLUSIVE_FIELD_GROUPS.find((g) => g.includes(field.field_key));
  if (!group) return false;
  return group.some((key) => key !== field.field_key && values[key]?.value === true);
}

// Whether a Target Field already holds an answer. A `multiple` picker (体調)
// may legitimately be left empty, so it always counts as answered.
function isTargetFieldAnswered(
  field: Pick<Field, "field_key"> & { field_type?: string },
  values: Record<string, { value?: any; comment?: string }>
) {
  const group = getGroupTargetFields().find((g) => g.field_key === field.field_key);
  if (group) return !!group.multiple || groupLeafOptions(group.options).some((o) => isGroupOptionSelected(o, values));
  // A checkbox / text category added in マスター is optional (unchecked or
  // blank is a valid answer), so it never holds back 保存.
  if (field.field_type === "checkbox" || field.field_type === "text") return true;
  const v = values[field.field_key]?.value;
  return v !== undefined && v !== null && v !== "";
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}
function toIsoDate(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function toYearMonth(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

// Recognizes a spoken date and resolves it to both an ISO date (for the daily
// 記録日 field) and a year-month (for the monthly 対象年月 field) — the caller
// picks whichever applies to the screen currently in view. Only matches when the
// ENTIRE utterance is date-shaped (anchored regexes), so it can't misfire on a
// sentence that merely contains a date-like fragment partway through.
function parseSpokenDate(utterance: string): { date?: string; month?: string } | null {
  const cleaned = normalizeJa(utterance);
  if (!cleaned) return null;

  const today = new Date();
  if (/^(今日|本日|きょう)$/.test(cleaned)) {
    return { date: toIsoDate(today), month: toYearMonth(today) };
  }
  if (/^(昨日|さくじつ|きのう)$/.test(cleaned)) {
    const d = new Date(today);
    d.setDate(d.getDate() - 1);
    return { date: toIsoDate(d), month: toYearMonth(d) };
  }
  if (/^(明日|あした|あす)$/.test(cleaned)) {
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    return { date: toIsoDate(d), month: toYearMonth(d) };
  }

  // "2026年8月6日" / "8月6日" (year defaults to the current year when omitted).
  let m = cleaned.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/);
  if (m) {
    const year = m[1] ? Number(m[1]) : today.getFullYear();
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { date: `${year}-${pad2(month)}-${pad2(day)}`, month: `${year}-${pad2(month)}` };
  }

  // "2026年8月" / "8月" — month-only, mainly for the 対象年月 field.
  m = cleaned.match(/^(?:(\d{4})年)?(\d{1,2})月$/);
  if (m) {
    const year = m[1] ? Number(m[1]) : today.getFullYear();
    const month = Number(m[2]);
    if (month < 1 || month > 12) return null;
    return { month: `${year}-${pad2(month)}` };
  }

  return null;
}

// An identical final within this window is the recognizer repeating itself.
const DUPLICATE_FINAL_MS = 1500;
// A copy of an utterance already acted on (Chrome re-delivering it, or the
// final result arriving after a quick answer) shows up within this window.
const SAME_UTTERANCE_MS = 2500;
// A short answer that exactly names a current choice (or よし/なし) is acted on
// once the in-progress (interim) text has held still this long, instead of
// waiting for the browser's own end-of-speech pause (often a second or more).
const QUICK_ANSWER_STABLE_MS = 500;
// Retries when the browser refuses to restart recognition right after it ended.
const RESTART_RETRY_MS = 300;
const RESTART_MAX_TRIES = 5;

async function canRecordMic() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !navigator.mediaDevices?.getUserMedia) {
    alert("このブラウザは音声認識に対応していません。手入力をご利用ください。");
    return false;
  }
  try {
    const perm = (navigator as any).permissions?.query
      ? await (navigator as any).permissions.query({ name: "microphone" as any })
      : null;
    if (perm && perm.state === "denied") {
      alert("マイクへのアクセスが拒否されています。ブラウザのサイト設定で許可してください。");
      return false;
    }
  } catch {}
  return true;
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function currentYearMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export default function StatusMatcher() {
  const { selectedPatient, selectPatient } = usePatient();
  const { user } = useAuth();

  const [screenKey, setScreenKey] = useState<string>("daily_status");
  const [recordDate, setRecordDate] = useState(todayIso());
  const [yearMonth, setYearMonth] = useState(currentYearMonth());

  // Phone width: the toolbar fits on one row (date without the year,
  // icon-only 写真追加 / QR読取 — see the phone rules in the CSS).
  const [isPhone, setIsPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 575.98px)");
    const update = () => setIsPhone(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const [fields, setFields] = useState<Field[]>([]);
  const [focusKey, setFocusKey] = useState<string>("");
  // うけとり's heading — its マスター label (daily_target row).
  // daily_target master rows: 食べ残し / 体調 definitions and the on-screen
  // labels (headings) of うけとり and categories added in マスター.
  const [groupRows, setGroupRows] = useState<Field[]>([]);
  const [values, setValues] = useState<Record<string, { value?: any; comment?: string }>>({});
  const [isListening, setIsListening] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [, setStatusMsg] = useState("");
  const [matchStatus, setMatchStatus] = useState<"none" | "match" | "no-match">("none");
  const [matches, setMatches] = useState<Match[]>([]);
  const [manualText, setManualText] = useState("");
  const [patientVoiceText, setPatientVoiceText] = useState("");
  const [patientVoiceRequestId, setPatientVoiceRequestId] = useState(0);
  // Covers both the Target Field voice match (synchronous) and the Target
  // Users voice search (async, resolved via PatientSelector's onExternalVoiceResult) —
  // the mic stays disabled for the duration of whichever is in flight.
  const [isSearching, setIsSearching] = useState(false);
  // Read by the mic restart after a spoken question: that callback was created
  // renders earlier, and a stale `isSearching === true` there used to leave
  // the mic off for good (nothing heard until the mic button was pressed).
  const isSearchingRef = useRef(false);
  isSearchingRef.current = isSearching;
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false);
  // Selected but not yet uploaded — local object URLs only, discarded unless 保存 is pressed.
  const [pendingPhotos, setPendingPhotos] = useState<{ id: number; file: File; url: string }[]>([]);
  // Just uploaded by 保存 — their thumbnails' space stays in the photo strip
  // (empty) so saving doesn't make the strip disappear and shift the screen.
  // Cleared with the pending ones (patient/date/screen change) or replaced by
  // the next photo.
  const [savedPhotos, setSavedPhotos] = useState<{ id: number; file: File; url: string }[]>([]);
  const savedPhotosRef = useRef(savedPhotos);
  savedPhotosRef.current = savedPhotos;
  const [savingRecord, setSavingRecord] = useState(false);
  // Synchronous in-flight guard: the state above only updates on the next
  // render, so a fast double-click or a spoken "保存" during a save would
  // otherwise slip through and submit twice.
  const savingRecordRef = useRef(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  const fieldMenuRef = useRef<HTMLDivElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPhotosRef = useRef(pendingPhotos);
  const pendingIdRef = useRef(0);
  const recognitionRef = useRef<any>(null);
  const isListeningRef = useRef(false);
  const lastFinalRef = useRef<string>("");
  // When lastFinalRef was set: an identical final is only a duplicate when it
  // comes right after the first one (the recognizer double-firing), not when
  // the user says the same thing again later (e.g. repeating after a miss).
  const lastFinalAtRef = useRef(0);
  // The last utterance acted on (folded, polite ending dropped) and when.
  // Unlike lastFinalRef it is never reset on a category change: Chrome
  // (Android especially) can deliver one utterance twice, and the copy must
  // not answer the category the flow has just moved to (「なし」 on one item
  // also answering the next one and skipping it).
  const lastHandledRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  // When the last spoken prompt finished: an identical answer after a new
  // question is a real answer to that question, not a copy.
  const promptEndedAtRef = useRef(0);
  // Increments per spoken prompt; see speak().
  const speakSeqRef = useRef(0);
  // The prompt the app is speaking (or last spoke), so the mic, which stays on
  // during it, can tell the app's own voice from the user's answer.
  const promptRef = useRef<{ text: string; active: boolean }>({ text: "", active: false });
  // Comment dictation (started by saying 「コメント」): while on, everything
  // spoken goes into the focused item's comment instead of being read as an
  // answer, until 「コメント終了」. The ref is read from the long-lived
  // recognition callback; the state drives the comment box highlight.
  const [commentMode, setCommentMode] = useState(false);
  const commentModeRef = useRef(false);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const setCommentModeOn = (on: boolean) => {
    commentModeRef.current = on;
    setCommentMode(on);
  };
  const focusKeyRef = useRef<string>("");
  const valuesRef = useRef<Record<string, { value?: any; comment?: string }>>({});
  const patientFieldVoiceKeyRef = useRef<string | null>(null);
  // A long-lived recognition session's onresult closure can outlive several renders
  // (see createRecognition), so screenKey must be read through a
  // ref — same reason focusKey/values are — otherwise a voice-spoken date after
  // switching 日次記録/月次報告 while still listening would apply to the wrong field.
  const screenKeyRef = useRef<string>(screenKey);
  // handleSaveRecord is reachable from that same stale closure via the spoken "保存"
  // command, so it needs its own fresh reads too — otherwise saying a date command
  // ("8月6日") and then "保存" in one listening session saves under the date/patient
  // that was current when recognition started, not the one just set, and the record
  // silently lands on the wrong day/month and never shows up in the report.
  const selectedPatientRef = useRef(selectedPatient);
  const recordDateRef = useRef(recordDate);
  const yearMonthRef = useRef(yearMonth);
  // Sequential auto-flow phase: "off" (manual, existing behavior) | "field"
  // (auto-asking Target Fields in order). A ref because handleFinalTranscript's
  // long-lived recognition closure needs the current value, not the one at mount.
  const flowPhaseRef = useRef<"off" | "field">("off");
  // Skips starting the auto-flow for a patient already selected when this
  // screen mounts/reloads (e.g. restored from localStorage) — it should only
  // kick in the moment a patient is newly selected during this session.
  const patientFlowMountedRef = useRef(false);
  // How the next patient selection is being made. Set just before a QR scan,
  // voice search or manual pick from the list selects a patient; anything
  // else (e.g. the patient restored from localStorage on reload) leaves it
  // null. Only these user selections start the auto-flow.
  const patientSelectSourceRef = useRef<"qr" | "voice" | "manual" | null>(null);
  // Set on mount when the user has just come back from the 報告書 screen —
  // the Target Field voice-over then restarts once the fields and this
  // patient's saved record have loaded (see the resume effect below).
  const resumeFlowRef = useRef(false);
  // Whether the saved record for the current patient + date/month has
  // finished loading, so a resumed flow knows which fields are answered.
  const [recordLoaded, setRecordLoaded] = useState(false);

  useEffect(() => {
    focusKeyRef.current = focusKey;
  }, [focusKey]);

  useEffect(() => {
    screenKeyRef.current = screenKey;
  }, [screenKey]);

  useEffect(() => {
    valuesRef.current = values;
  }, [values]);

  useEffect(() => {
    selectedPatientRef.current = selectedPatient;
  }, [selectedPatient]);

  useEffect(() => {
    recordDateRef.current = recordDate;
  }, [recordDate]);

  useEffect(() => {
    yearMonthRef.current = yearMonth;
  }, [yearMonth]);

  useEffect(() => {
    pendingPhotosRef.current = pendingPhotos;
  }, [pendingPhotos]);

  // Revoke any still-unsaved preview URLs on unmount so they don't leak.
  useEffect(() => {
    return () => {
      pendingPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
      savedPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    };
  }, []);

  // Load master fields whenever the screen changes.
  useEffect(() => {
    (async () => {
      const rows = await fetchStatusFields(screenKey);
      // 食べ残し / 体調 label and options come from the master too (falling
      // back to the built-in ones if they can't be loaded). Set before
      // setFields so the re-render already sees them.
      let targetRows: Field[] = [];
      if (screenKey === "daily_status") {
        targetRows = await fetchStatusFields(TARGET_GROUP_SCREEN_KEY).catch(() => []);
        setGroupTargetFields(buildGroupTargetFields(targetRows, rows));
      }
      setGroupRows(targetRows);
      setFields(rows);
      // Start on the first Target Field entry (うけとり) rather than the first
      // master row (利用者選択); screens without entries keep the first row.
      const firstPicker = buildPickerFields(rows, targetRows)[0];
      if (firstPicker) setFocusKey(firstPicker.field_key);
      else if (rows.length) setFocusKey(rows[0].field_key);
      setManualText("");
    })();
  }, [screenKey]);

  // Re-read the master when this tab comes back into view, so categories /
  // options just saved in マスター (e.g. in another tab) show up here without
  // a reload. Keeps the current focus and any answers already given.
  useEffect(() => {
    if (screenKey !== "daily_status") return;
    let busy = false;
    const refresh = async () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const rows = await fetchStatusFields(screenKey);
        const targetRows = await fetchStatusFields(TARGET_GROUP_SCREEN_KEY).catch(() => []);
        setGroupTargetFields(buildGroupTargetFields(targetRows, rows));
        setGroupRows(targetRows);
        setFields(rows);
      } catch {
        // Keep what's on screen if the master can't be reached.
      } finally {
        busy = false;
      }
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [screenKey]);

  // Load any already-saved record for this patient + date/month, so re-visiting edits instead of starting blank.
  useEffect(() => {
    if (!selectedPatient) return;
    setRecordLoaded(false);
    (async () => {
      try {
        const params =
          screenKey === "daily_status"
            ? { screen_key: screenKey, patient_id: selectedPatient.id, from: recordDate, to: recordDate }
            : { screen_key: screenKey, patient_id: selectedPatient.id, record_year_month: yearMonth };
        const rows = await fetchStatusRecords(params);
        setValues(rows[0]?.values || {});
      } catch (e) {
        console.error("failed to load existing record", e);
        setValues({});
      } finally {
        setRecordLoaded(true);
      }
    })();
  }, [selectedPatient, screenKey, recordDate, yearMonth]);

  // Switching patient/date/screen discards any not-yet-saved previews — they
  // were staged for whichever record was showing when they were picked.
  useEffect(() => {
    pendingPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    setPendingPhotos([]);
    savedPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    setSavedPhotos([]);
  }, [selectedPatient, screenKey, recordDate, yearMonth]);

  // Kicks off the sequential Target Field auto-flow the moment a patient is
  // newly selected by QR scan, voice search or a manual pick from the list —
  // but not for a patient already selected when this screen first
  // mounts/reloads.
  useEffect(() => {
    const source = patientSelectSourceRef.current;
    patientSelectSourceRef.current = null;
    if (!patientFlowMountedRef.current) {
      patientFlowMountedRef.current = true;
      return;
    }
    if (!selectedPatient) return;
    if (source) {
      startAutoFlow();
    } else {
      // Selected some other way (e.g. restored after reload): end any
      // auto-flow still running for the previous patient, so its questions
      // don't carry on for this one. The mic is left as it is.
      const wasActive = flowPhaseRef.current !== "off";
      flowPhaseRef.current = "off";
      if (wasActive && typeof window !== "undefined") window.speechSynthesis?.cancel();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPatient?.id]);

  // The strip here is a staging area only — once 保存 uploads them they're
  // dropped from view immediately after. 対象フィールド has no photo history of
  // its own; 報告書's 写真を見る is the only place saved photos are browsed.
  const pendingDisplay = useMemo<StatusPhoto[]>(
    () =>
      pendingPhotos.map((p) => ({
        id: p.id,
        url: p.url,
        original_filename: p.file.name,
      })),
    [pendingPhotos]
  );

  // 写真追加 goes straight to the camera; the file picker is only the fallback
  // CameraCapture offers when the camera can't be opened.
  const handlePhotoButtonClick = () => setCameraOpen(true);

  // Scans a Target User QR code, reads the Target User ID off it, and selects
  // that patient the same way a voice/manual pick does.
  const handleQrScan = async (raw: string) => {
    setQrOpen(false);
    const targetUserId = parseTargetUserId(raw);
    if (!targetUserId) {
      setStatusMsg("❌ QRコードから利用者IDを読み取れませんでした");
      return;
    }
    setIsSearching(true);
    try {
      const patient = await findPatientByTargetUserId(targetUserId);
      if (patient) {
        // Re-scanning the patient already selected doesn't change the
        // selection, so don't leave a "qr" mark for a later manual pick.
        if (patient.id !== selectedPatientRef.current?.id) patientSelectSourceRef.current = "qr";
        selectPatient(patient);
        setStatusMsg(`✅ ${withSama(patient.name)} を選択しました`);
      } else {
        setStatusMsg(`❌ ID ${targetUserId} の利用者が見つかりませんでした`);
      }
    } catch (e) {
      console.error("QR patient lookup failed", e);
      setStatusMsg("❌ 利用者の検索に失敗しました");
    } finally {
      setIsSearching(false);
    }
  };

  const handlePickFromFile = () => {
    setCameraOpen(false);
    photoInputRef.current?.click();
  };

  // Only one photo per patient per day is kept, so a new one replaces whatever
  // was already staged rather than adding to it. Takes ownership of `url`.
  const stagePhoto = (file: File, url: string) => {
    pendingIdRef.current -= 1;
    const item = { id: pendingIdRef.current, file, url };
    setPendingPhotos((prev) => {
      prev.forEach((p) => URL.revokeObjectURL(p.url));
      return [item];
    });
    savedPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    setSavedPhotos([]);
  };

  // Confirmed in the camera's review step — staged as a local preview only;
  // nothing is sent to the server until 保存 is pressed.
  const handleCameraConfirm = (file: File) => {
    stagePhoto(file, URL.createObjectURL(file));
    setCameraOpen(false);
    setStatusMsg("📷 写真を追加しました（保存でアップロード）");
  };

  const handlePhotoFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const file = fileList[0];
    stagePhoto(file, URL.createObjectURL(file));
    if (photoInputRef.current) photoInputRef.current.value = "";
  };

  const handleRemovePendingPhoto = (photo: StatusPhoto) => {
    setPendingPhotos((prev) => {
      const target = prev.find((p) => p.id === photo.id);
      if (target) URL.revokeObjectURL(target.url);
      return prev.filter((p) => p.id !== photo.id);
    });
    setLightboxIndex((idx) => {
      if (idx === null) return idx;
      const remaining = pendingPhotos.filter((p) => p.id !== photo.id);
      if (remaining.length === 0) return null;
      return Math.min(idx, remaining.length - 1);
    });
  };

  const focusField = useMemo(
    () => fields.find((f) => f.field_key === focusKey),
    [fields, focusKey]
  );
  const isPatientSelectField = focusField?.field_label === PATIENT_SELECT_FIELD_LABEL;
  const focusGroupField = useMemo(
    () => getGroupTargetFields().find((g) => g.field_key === focusKey),
    // `fields` too: the groups are reloaded from the master alongside it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [focusKey, fields]
  );
  const pickerFields = useMemo(() => buildPickerFields(fields, groupRows), [fields, groupRows]);
  // Where the comment box reads/writes for the focused Target Field. Picker-only
  // fields (食べ残し / 体調) have no column of their own, so their comment goes
  // on the report column they sit in front of.
  // (A category with コメント入力 off in マスター shows no comment box.)
  const commentKey = focusGroupField
    ? focusGroupField.comment === false
      ? undefined
      : focusGroupField.anchorKey
    : focusField?.field_key;
  // 保存 is only shown once every Target Field has an answer (skipped ones
  // don't count). A `multiple` picker (体調) may legitimately be left empty,
  // so it never holds this back. Screens without Target Fields always show it.
  const allTargetFieldsAnswered = useMemo(
    () =>
      pickerFields.every((f) => shouldSkipInAutoFlow(f, values) || isTargetFieldAnswered(f, values)),
    [pickerFields, values]
  );
  // Unpicks one option in `next` (in place) — a shared text column (複数選択
  // テキスト) only loses this name.
  const clearLeaf = (leaf: GroupOption, next: Record<string, { value?: any; comment?: string }>) => {
    if (!leaf.key) return;
    const cur = next[leaf.key]?.value;
    if (leaf.listValue) {
      if (listValues(cur).includes(leaf.value)) {
        next[leaf.key] = { ...(next[leaf.key] || {}), value: toggledListValue(cur, leaf.value, false) };
      }
    } else if (cur === leaf.value) {
      next[leaf.key] = { ...(next[leaf.key] || {}), value: leaf.value === true ? false : "" };
    }
  };

  // Picks one option in `next` (in place).
  const setLeaf = (leaf: GroupOption, next: Record<string, { value?: any; comment?: string }>) => {
    if (!leaf.key) return;
    next[leaf.key] = {
      ...(next[leaf.key] || {}),
      value: leaf.listValue ? toggledListValue(next[leaf.key]?.value, leaf.value, true) : leaf.value,
    };
  };

  // Each category's own 「なし」 (no issue with that question only).
  const isNoneOption = (o: GroupOption) => o.label === "なし";
  const noneOptionOf = (group: GroupTargetField) => groupLeafOptions(group.options).find(isNoneOption);

  // Applied to `next` (in place) just before `option` is picked:
  // - An issue (anything but 「なし」) in a category after 食べ残し means not
  //   everything is fine, so the global 問題なし is unchecked. The other
  //   categories keep their answers.
  // - On a 複数選択 category, 「なし」 and the issues exclude each other:
  //   「なし」 clears the issues, an issue clears 「なし」.
  const applyPickRules = (
    group: GroupTargetField,
    option: GroupOption,
    next: Record<string, { value?: any; comment?: string }>
  ) => {
    const isNone = option.label === "なし";
    if (!isNone && group.field_key !== "__tabenokoshi" && next[NO_ISSUES_KEY]?.value === true) {
      next[NO_ISSUES_KEY] = { ...next[NO_ISSUES_KEY], value: false };
    }
    if (!group.multiple) return;
    for (const leaf of groupLeafOptions(group.options)) {
      if (leaf === option) continue;
      if (isNone || leaf.label === "なし") clearLeaf(leaf, next);
    }
  };

  // `replace` (used for voice answers) clears the field's previous selection
  // first so only the newly spoken option remains — even on a `multiple`
  // picker, where a tap toggles options individually instead.
  const selectGroupOption = (group: GroupTargetField, option: GroupOption, replace = false) => {
    // A parent (体調他) only groups its always-listed follow-ups; nothing to record.
    if (option.next) return;
    const v = valuesRef.current;
    const next = { ...v };
    if (group.multiple && !replace) {
      const wasSelected = isGroupOptionSelected(option, v);
      if (!wasSelected) applyPickRules(group, option, next);
      next[option.key!] = {
        ...(next[option.key!] || {}),
        value: option.listValue
          ? toggledListValue(next[option.key!]?.value, option.value, !wasSelected)
          : wasSelected
            ? option.value === true
              ? false
              : ""
            : option.value,
      };
      valuesRef.current = next;
      setValues(next);
      setStatusMsg(
        `${group.field_label}: 「${option.label}」を${wasSelected ? "外しました" : "記録しました"}（複数選択可）`
      );
      return;
    }
    applyPickRules(group, option, next);
    for (const leaf of groupLeafOptions(group.options)) {
      if (!leaf.key || leaf.key === option.key) continue;
      if (v[leaf.key]?.value === leaf.value) {
        next[leaf.key] = { ...(next[leaf.key] || {}), value: leaf.value === true ? false : "" };
      }
    }
    next[option.key!] = { ...(next[option.key!] || {}), value: option.value };
    valuesRef.current = next;
    setValues(next);
    setStatusMsg(`${group.field_label}: 「${option.label}」を記録しました`);
  };

  // Turns one option of a `multiple` picker on or off (voice answers) — unlike a
  // tap it never toggles, so naming an already-picked option keeps it picked.
  const setMultiGroupOption = (option: GroupOption, on: boolean, base: Record<string, { value?: any; comment?: string }>) => {
    if (!option.key) return base;
    const current = base[option.key]?.value;
    if (option.listValue) {
      return {
        ...base,
        [option.key]: { ...(base[option.key] || {}), value: toggledListValue(current, option.value, on) },
      };
    }
    if (!on && current !== option.value) return base;
    return {
      ...base,
      [option.key]: { ...(base[option.key] || {}), value: on ? option.value : option.value === true ? false : "" },
    };
  };

  useEffect(() => {
    setManualText(String(values[focusKey]?.value ?? ""));
    setFieldMenuOpen(false);
  }, [focusKey]);

  // Comment dictation belongs to the item (and patient) it was started on.
  useEffect(() => {
    setCommentModeOn(false);
  }, [focusKey, selectedPatient?.id]);

  // 「次へ」-passed categories are per patient.
  useEffect(() => {
    passedKeysRef.current = new Set();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPatient?.id]);

  useEffect(() => {
    if (!fieldMenuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (fieldMenuRef.current && !fieldMenuRef.current.contains(e.target as Node)) {
        setFieldMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [fieldMenuOpen]);

  // On unmount (e.g. navigating away to another screen while still listening),
  // detach the handlers before stopping — otherwise the old instance's onend
  // fires after unmount and, since isListeningRef still reads true, restarts
  // itself in the background. That zombie session then occupies the browser's
  // single speech-recognition slot forever, so the next time this screen mounts
  // and the user presses the mic, start() silently fails with nothing listening.
  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      if (rec) {
        rec.onend = null;
        rec.onerror = null;
        rec.onresult = null;
        try {
          rec.stop();
        } catch {}
      }
      isListeningRef.current = false;
    };
  }, []);

  // Builds a fresh recognition instance rather than reusing one that just ended —
  // some browsers throw InvalidStateError when start() is called again on the same
  // instance too soon after onend, which used to silently kill voice input for good
  // (most noticeably right after saying/clicking "保存", the natural pause point).
  const createRecognition = () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "ja-JP";
    // Extra hypotheses let a short yes/no answer ("よし"/"なし") still be
    // picked up when the recognizer's top guess is a homophone — see
    // pickAnswerAlternative. The top guess ([0]) is unchanged.
    rec.maxAlternatives = 5;

    // Quick answers: a result whose interim text is already an exact answer is
    // handled once it holds still (QUICK_ANSWER_STABLE_MS); its later final is
    // then skipped so the answer isn't applied twice. Per instance.
    let committedIndex = -1;
    let pending: { index: number; text: string; timer: ReturnType<typeof setTimeout> } | null = null;
    const clearPending = () => {
      if (pending) clearTimeout(pending.timer);
      pending = null;
    };

    // Results that began while the app was speaking a prompt: they hold the
    // app's own voice (and maybe the user's answer right after it).
    let maxSeenIndex = -1;
    const echoIndexes = new Set<number>();

    rec.onresult = (e: any) => {
      let interim = "";
      let lastInterim: { index: number; text: string } | null = null;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (i > maxSeenIndex) {
          maxSeenIndex = i;
          if (isPromptEcho()) echoIndexes.add(i);
        }
        const chunk = e.results[i][0].transcript.trim();
        if (echoIndexes.has(i)) {
          if (!e.results[i].isFinal) continue; // don't show / act on the echo
          // Keep only what was said after the prompt (「体調 ふらつき」 → 「ふらつき」).
          const rest = stripPromptEcho(chunk);
          if (rest) handleFinalTranscript(rest, []);
          continue;
        }
        if (e.results[i].isFinal) {
          // A final means the utterance ended — a quick answer still waiting
          // belongs to it (Chrome may report the final at another index), so
          // never let that timer act on it a second time.
          clearPending();
          if (i === committedIndex) continue; // already handled from its interim
          const alternatives: string[] = [];
          for (let j = 1; j < e.results[i].length; j++) {
            const alt = e.results[i][j]?.transcript?.trim();
            if (alt) alternatives.push(alt);
          }
          handleFinalTranscript(chunk, alternatives);
        } else if (i !== committedIndex) {
          interim += chunk;
          lastInterim = { index: i, text: chunk };
        }
      }
      setTranscript(interim);

      if (lastInterim && isQuickAnswer(lastInterim.text)) {
        if (pending?.index === lastInterim.index && pending.text === lastInterim.text) return;
        clearPending();
        const { index, text } = lastInterim;
        pending = {
          index,
          text,
          timer: setTimeout(() => {
            pending = null;
            if (recognitionRef.current !== rec || !isListeningRef.current) return;
            committedIndex = index;
            setTranscript("");
            handleFinalTranscript(text, []);
          }, QUICK_ANSWER_STABLE_MS),
        };
      } else if (lastInterim) {
        clearPending(); // still talking (or not an exact answer) — wait for the final
      }
    };

    // The browser ended this session on its own (e.g. after a pause in speech) —
    // it's already fully torn down at this point, so it's safe to start a new one.
    rec.onend = () => {
      clearPending();
      if (isListeningRef.current && recognitionRef.current === rec) startFreshRecognition();
    };
    rec.onerror = (ev: any) => {
      console.warn("Speech error:", ev?.error);
      // "no-speech" fires routinely during pauses; onend already restarts listening, so ignore it.
      if (ev?.error === "no-speech" || ev?.error === "aborted") return;

      const ERROR_MESSAGES: Record<string, string> = {
        "not-allowed": "マイクへのアクセスが拒否されました。ブラウザのサイト設定で許可してください。",
        "service-not-allowed": "マイクへのアクセスが拒否されました。ブラウザのサイト設定で許可してください。",
        "audio-capture": "マイクを利用できませんでした。他のアプリがマイクを使用していないか確認してください。",
        network: "音声認識サーバーに接続できませんでした。ネットワーク接続を確認してください。",
      };
      stopAll();
      setStatusMsg(`❌ ${ERROR_MESSAGES[ev?.error] || "音声認識でエラーが発生しました"}`);
    };

    return rec;
  };

  // Restarts listening. The browser sometimes refuses start() right after the
  // previous session ended; that used to leave the mic looking on while
  // nothing was heard, so retry a few times before giving up visibly.
  const startFreshRecognition = (attempt = 0) => {
    if (!isListeningRef.current) return;
    try {
      recognitionRef.current = createRecognition();
      recognitionRef.current.start();
    } catch (err) {
      console.warn("voice restart failed:", err);
      // While a prompt is playing (Android can refuse the mic then), keep
      // retrying without using up the attempts.
      const next = isPromptEcho() ? attempt : attempt + 1;
      if (next < RESTART_MAX_TRIES) {
        setTimeout(() => startFreshRecognition(next), RESTART_RETRY_MS);
      } else {
        stopAll();
        setStatusMsg("❌ 音声認識を再開できませんでした。マイクボタンを押してください。");
      }
    }
  };

  // True while the app's prompt is being spoken (queued or audible). Checked
  // against the speech engine too, since its onend sometimes never fires.
  const isPromptEcho = (): boolean => {
    if (!promptRef.current.active) return false;
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    return !!synth && (synth.speaking || synth.pending);
  };

  // A result that began during the prompt: drop the prompt's own words and
  // return what the user said after it, or "" when it's only the echo (or
  // can't be told apart from it — never risk acting on the app's own voice,
  // e.g. a misheard category name re-opening the category in a loop).
  const stripPromptEcho = (heard: string): string => {
    const prompt = promptRef.current.text.trim();
    const t = heard.trim();
    if (!prompt) return t;
    if (t.startsWith(prompt)) return t.slice(prompt.length).replace(/^[\s、。,.，．]+/, "");
    const ft = foldChoiceText(t);
    const fp = foldChoiceText(prompt);
    if (fp && ft.startsWith(fp)) return ft.slice(fp.length);
    return "";
  };

  // True when an in-progress utterance is already, word for word, an answer
  // to what's on screen: one of the active choices, 次へ, or よし/なし on a
  // checkbox field. Only these are acted on before the final result.
  const isQuickAnswer = (text: string): boolean => {
    if (!text || commentModeRef.current || !selectedPatientRef.current) return false;
    // 「戻る」「次へ」 on their own are complete commands too.
    const word = normalizeAnswer(text).replace(/[.]+$/, "");
    if (stepNavRef.current.shown && (BACK_NAV_COMMAND.test(word) || NEXT_NAV_COMMAND.test(word))) return true;
    const choices = activeTargetChoices();
    if (choices.length) {
      const spoken = foldChoiceText(text).replace(ANSWER_ENDING, "");
      if (!spoken) return false;
      if (choices.some((c) => choiceSpellings(c).some((sp) => foldChoiceText(sp) === spoken))) return true;
      const group = getGroupTargetFields().find((g) => g.field_key === focusKeyRef.current);
      return !!group?.multiple && NEXT_FIELD_COMMAND.test(normalizeJa(text));
    }
    const focused = fields.find((f) => f.field_key === focusKeyRef.current);
    return focused?.field_type === "checkbox" && isCheckboxAnswer(text);
  };

  const handleStartListening = async (resume: boolean = false) => {
    if (isListeningRef.current || isSearchingRef.current) return;
    // The permission check only matters when the user presses the mic; when
    // resuming after a spoken question it just delays listening, and the
    // first words of the answer were lost while it ran.
    if (!resume && !(await canRecordMic())) return;

    setTranscript("");
    // Resuming after a prompt keeps the prompt / last result on screen.
    if (!resume) setStatusMsg("");
    setMatchStatus("none");
    setMatches([]);

    try {
      recognitionRef.current = createRecognition();
      recognitionRef.current.start();
      setIsListening(true);
      isListeningRef.current = true;
    } catch (err: any) {
      console.error("SpeechRecognition start error:", err);
      alert("マイクを開始できませんでした。");
      stopAll();
    }
  };

  function stopAll() {
    try {
      if (recognitionRef.current) {
        recognitionRef.current.onend = null;
        recognitionRef.current.onerror = null;
        try {
          recognitionRef.current.stop();
        } catch {}
      }
    } finally {
      isListeningRef.current = false;
      setIsListening(false);
    }
  }

  const handleStopListening = () => stopAll();

  const setFieldValue = (key: string, value: any) => {
    setValues((v) => ({ ...v, [key]: { ...(v[key] || {}), value } }));
  };

  // Speaks a prompt aloud (the per-field question and the final save
  // confirmation). If the mic is already on it stays on: stopping it here and
  // restarting after the prompt left a 0.5–1.5 s gap (an Android beep) right
  // when people answer, so the answer was lost or cut off. What the mic hears
  // while the prompt plays is the app's own voice; createRecognition drops it
  // (see isPromptEcho / stripPromptEcho). If the mic was off, it starts once
  // the prompt is done, as before.
  const speak = (text: string) => {
    // Chrome sometimes never fires the utterance's onend (or fires it late),
    // which left the mic off after a question. Resume on whichever comes
    // first: onend/onerror, or a fallback based on the prompt's length.
    // Only the latest prompt resumes: one cut off by a newer prompt (its
    // onerror "interrupted", or its fallback timer) must not turn the mic on
    // while the newer one is still being spoken.
    const seq = ++speakSeqRef.current;
    let resumed = false;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const resumeListening = () => {
      if (resumed) return;
      resumed = true;
      if (fallback) clearTimeout(fallback);
      if (seq !== speakSeqRef.current) return;
      promptRef.current = { ...promptRef.current, active: false };
      promptEndedAtRef.current = Date.now();
      if (flowPhaseRef.current !== "off") void handleStartListening(true);
    };
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synth) {
      resumeListening();
      return;
    }
    synth.cancel();
    promptRef.current = { text, active: true };
    setTranscript("");
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "ja-JP";
    utter.onend = resumeListening;
    utter.onerror = resumeListening;
    synth.speak(utter);
    // Never resume while the prompt is still audible (the mic would hear it).
    const resumeWhenQuiet = () => {
      if (synth.speaking) fallback = setTimeout(resumeWhenQuiet, 500);
      else resumeListening();
    };
    fallback = setTimeout(resumeWhenQuiet, 2000 + text.length * 300);
  };

  // Moves the auto-flow to `field`: focuses it, resets the per-answer match
  // state, and asks the question by voice (which also (re)starts the mic).
  // `how` picks the announcement: the flow's first question, moving on to the
  // next category (「次は、食べ残しです」), or asking again for one that is
  // still unanswered.
  const goToField = (field: Field | GroupTargetField, how: "first" | "next" | "again" = "first") => {
    setFocusKey(field.field_key);
    focusKeyRef.current = field.field_key;
    // A new question expects a new answer — clear the duplicate-final guard
    // so answering "よし" again (same as the previous field) isn't dropped.
    lastFinalRef.current = "";
    setMatchStatus("none");
    setMatches([]);
    const name = "spokenLabel" in field ? field.spokenLabel : field.field_label;
    // Every announcement is just the category name (「うけとり」「食べ残し」…),
    // including asking again after 「コメント終了」. (`how` is kept for callers.)
    void how;
    const announcement = name;
    setStatusMsg(`🔊 ${announcement}`);
    speak(announcement);
  };

  // Categories the user deliberately moved past without picking anything —
  // 次へ on 体調 (where none is a valid answer), or 体調 after 問題なし — so
  // the flow doesn't keep coming back to them. Cleared when a flow starts or
  // the patient changes.
  const passedKeysRef = useRef<Set<string>>(new Set());

  // A spoken answer with the mic on (even one switched on by hand rather
  // than by the question flow) continues as the announced voice flow, so the
  // next category is read out without pressing anything.
  const continueVoiceFlow = () => {
    if (flowPhaseRef.current === "off" && isListeningRef.current) flowPhaseRef.current = "field";
  };

  // Whether a category counts as done for the voice flow: it has a selection,
  // is skipped (mutually exclusive group), or was deliberately passed.
  // Unlike isTargetFieldAnswered, an empty 体調 isn't done until passed.
  const isFlowFieldDone = (
    f: Field | GroupTargetField,
    snapshot: Record<string, { value?: any; comment?: string }>
  ) => {
    if (shouldSkipInAutoFlow(f, snapshot) || passedKeysRef.current.has(f.field_key)) return true;
    const group = getGroupTargetFields().find((g) => g.field_key === f.field_key);
    if (group) return groupLeafOptions(group.options).some((o) => isGroupOptionSelected(o, snapshot));
    const v = snapshot[f.field_key]?.value;
    return v !== undefined && v !== null && v !== "";
  };

  // After a voice command ends (e.g. 「コメント終了」): ask again for the
  // current category if it's still unanswered, otherwise announce the next
  // one in order (nothing after the last one).
  const announceCurrentOrNext = () => {
    if (!pickerFields.length || !selectedPatientRef.current) return;
    flowPhaseRef.current = "field";
    const snapshot = valuesRef.current;
    const current = pickerFields.find((f) => f.field_key === focusKeyRef.current);
    // A multiple-choice category (体調) stays open for more picks until 次へ,
    // so finishing a comment there returns to it rather than moving on.
    const currentGroup = getGroupTargetFields().find((g) => g.field_key === focusKeyRef.current);
    const stillOpen =
      !!currentGroup?.multiple &&
      !passedKeysRef.current.has(currentGroup.field_key) &&
      !(current && shouldSkipInAutoFlow(current, snapshot));
    if (current && (stillOpen || !isFlowFieldDone(current, snapshot))) {
      goToField(current, "again");
      return;
    }
    // The next category in order; on the last one, stay (saving is the
    // 保存 button or saying 「保存」).
    const next = nextSequentialField(focusKeyRef.current, snapshot);
    if (next) goToField(next, "next");
  };

  // The category right after `fromKey` in 表示順 — strictly forward, never
  // wrapping back to an earlier one. Passes over 利用者選択 and `skipKeys`.
  // undefined on the last category.
  const nextSequentialField = (
    fromKey: string,
    snapshot: Record<string, { value?: any; comment?: string }>,
    skipKeys: string[] = []
  ): Field | GroupTargetField | undefined => {
    const idx = pickerFields.findIndex((f) => f.field_key === fromKey);
    if (idx === -1) return undefined;
    return pickerFields
      .slice(idx + 1)
      .find((f) => !shouldSkipInAutoFlow(f, snapshot) && !skipKeys.includes(f.field_key));
  };

  // Called right after `fromKey` has been answered (by voice or by tapping a
  // choice on screen) while the auto-flow is active — advances to the next
  // not-skipped field, or asks to save if that was the last one.
  // `valuesSnapshot` lets the caller pass the value it just set explicitly,
  // since `values`/`valuesRef` may not have committed that update yet by the
  // time this runs (needed so a same-tick mutually-exclusive-group skip sees
  // the answer that was just given, not the one from before it).
  // `skipKeys`: further fields to pass over this time (体調 after a spoken 問題なし).
  const advanceFlow = (
    fromKey: string,
    valuesSnapshot?: Record<string, { value?: any; comment?: string }>,
    skipKeys: string[] = []
  ) => {
    if (flowPhaseRef.current !== "field") return;
    if (focusKeyRef.current !== fromKey) return;
    const snapshot = valuesSnapshot ?? valuesRef.current;
    if (pickerFields.findIndex((f) => f.field_key === fromKey) === -1) return;
    skipKeys.forEach((k) => passedKeysRef.current.add(k));
    // Straight on to the next category in order; the last one stays put.
    const next = nextSequentialField(fromKey, snapshot, skipKeys);
    if (next) goToField(next, "next");
  };

  // 次へ (said on 体調): inside the auto-flow, advance as usual (which
  // asks the next question by voice); otherwise just move focus to the next
  // Target Field entry.
  const proceedToNextTargetField = (fromKey: string, valuesSnapshot?: Record<string, { value?: any; comment?: string }>) => {
    // Saying 次へ is an answer in itself (体調 may be left empty).
    passedKeysRef.current.add(fromKey);
    continueVoiceFlow();
    if (flowPhaseRef.current === "field") {
      advanceFlow(fromKey, valuesSnapshot);
      return;
    }
    if (focusKeyRef.current !== fromKey) return;
    const idx = pickerFields.findIndex((f) => f.field_key === fromKey);
    const next = idx === -1 ? undefined : pickerFields[idx + 1];
    if (!next) return;
    setFocusKey(next.field_key);
    focusKeyRef.current = next.field_key;
  };

  // After an option is tapped on screen: moves straight on to the next Target
  // Field so 次へ doesn't need pressing. Inside the auto-flow this is the usual
  // advance (asking the next question by voice); otherwise it just moves focus
  // to the next not-skipped field — on the last one it stays put.
  const advanceAfterSelection = (
    fromKey: string,
    valuesSnapshot?: Record<string, { value?: any; comment?: string }>,
    skipKeys: string[] = []
  ) => {
    if (flowPhaseRef.current === "field") {
      advanceFlow(fromKey, valuesSnapshot, skipKeys);
      return;
    }
    if (flowPhaseRef.current !== "off") return;
    if (focusKeyRef.current !== fromKey) return;
    const snapshot = valuesSnapshot ?? valuesRef.current;
    const idx = pickerFields.findIndex((f) => f.field_key === fromKey);
    if (idx === -1) return;
    // On the last category (in マスター's 表示順) it stays put; saving is
    // the 保存 button.
    const next = nextSequentialField(fromKey, snapshot, skipKeys);
    if (next) {
      setFocusKey(next.field_key);
      focusKeyRef.current = next.field_key;
    }
  };

  // Ends the voice-question flow when saving: stops the mic right away and
  // keeps anything still in flight — pending TTS, or a trailing result from
  // the session being stopped — from asking again or being read as a new
  // command.
  const endVoiceFlow = () => {
    setCommentModeOn(false);
    flowPhaseRef.current = "off";
    if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    if (recognitionRef.current) recognitionRef.current.onresult = null;
    stopAll();
  };

  // ---------- 戻る / 次へ buttons ----------
  // Step through the categories in 表示順, one at a time, in either
  // direction. Nothing entered is cleared — values stay as they are, so an
  // answer can be checked or changed (e.g. 体調 after 問題なし, which the
  // flow otherwise skips) without leaving this screen. The last category is
  // the end; saving is the 保存 button.
  const navSteps = pickerFields.filter((f) => !shouldSkipInAutoFlow(f, values));
  const navIndex = navSteps.findIndex((f) => f.field_key === focusKey);

  const navigateToStep = (target: Field | GroupTargetField | undefined, direction: "back" | "next") => {
    if (savingRecordRef.current) return;
    // The voice question flow keeps going (announcing where it moved to)
    // when it was running; tap-only use just moves the screen.
    const voice = flowPhaseRef.current === "field";
    // Going forward past 体調 (where nothing picked is a valid answer) counts
    // as answering it, the same as saying 「次へ」.
    const current = navSteps[navIndex];
    if (direction === "next" && current && getGroupTargetFields().find((g) => g.field_key === current.field_key)?.multiple) {
      passedKeysRef.current.add(current.field_key);
    }
    // Nothing before the first / after the last category (次へ / 戻る are
    // disabled there).
    if (!target) return;
    if (voice) {
      flowPhaseRef.current = "field";
      goToField(target, "next");
    } else {
      flowPhaseRef.current = "off";
      setFocusKey(target.field_key);
      focusKeyRef.current = target.field_key;
    }
  };

  // The step after the one on screen, strictly in 表示順. If the screen is on
  // something outside the list (e.g. 利用者選択), the first step after it —
  // never back to the start.
  const nextNavStep = (): Field | GroupTargetField | undefined => {
    if (navIndex !== -1) return navSteps[navIndex + 1];
    const pos = pickerFields.findIndex((f) => f.field_key === focusKey);
    return pickerFields.slice(pos + 1).find((f) => navSteps.includes(f));
  };

  const goBackStep = () => {
    if (navIndex > 0) navigateToStep(navSteps[navIndex - 1], "back");
  };

  const goNextStep = () => {
    navigateToStep(nextNavStep(), "next");
  };

  const canGoBack = !savingRecord && navIndex > 0;
  // The last category is the end.
  const canGoNext = !savingRecord && !!nextNavStep();

  // Latest 戻る / 次へ button state and handlers, for the voice commands
  // 「戻る」「次へ」: the recognition callback was created renders earlier, so
  // it must not call goBackStep / goNextStep directly (they read the focus
  // and values of the render they came from). Updated every render.
  const stepNavRef = useRef({ shown: false, canGoBack: false, canGoNext: false, back: goBackStep, next: goNextStep });
  stepNavRef.current = {
    shown: !!selectedPatient && navSteps.length > 0,
    canGoBack,
    canGoNext,
    back: goBackStep,
    next: goNextStep,
  };

  // Starts the sequential Target Field auto-flow from the first not-skipped
  // Target Field entry (same entries, same order as the 対象フィールド dropdown)
  // — called once a patient is newly selected (QR/voice/manual pick).
  const startAutoFlow = () => {
    if (!pickerFields.length) return;
    // A fresh start supersedes any pending resume-after-report.
    resumeFlowRef.current = false;
    flowPhaseRef.current = "field";
    passedKeysRef.current = new Set();
    const first = pickerFields.find((f) => !shouldSkipInAutoFlow(f, valuesRef.current));
    if (!first) return;
    goToField(first);
  };

  // Restarts the auto-flow after coming back from another page (報告書,
  // マスター, …): always from the first category in マスター's 表示順
  // (うけとり) — announced by its 報告書の列名, the mic then listening — so
  // coming back never opens on an item further down the list.
  const resumeAutoFlow = () => {
    resumeFlowRef.current = false;
    if (!pickerFields.length) return;
    startAutoFlow();
  };

  useEffect(() => {
    if (consumeVoiceFlowResume()) resumeFlowRef.current = true;
    // Leaving this page (to any other page, with a patient selected): mark
    // the return, so the voice-over starts again when the user comes back.
    // Any speech still playing stops here, so it never carries on over the
    // other page.
    return () => {
      if (selectedPatientRef.current) markVoiceFlowResume();
      if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!resumeFlowRef.current) return;
    if (!selectedPatient || !recordLoaded || !pickerFields.length) return;
    // Don't talk over a flow the user already started some other way.
    if (flowPhaseRef.current !== "off") {
      resumeFlowRef.current = false;
      return;
    }
    resumeAutoFlow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPatient?.id, recordLoaded, pickerFields]);

  const checkMatchAgainstPhrases = (text: string, phrases: string[], targetKey: string) => {
    const cleanedTranscript = normalizeJa(text);
    if (!cleanedTranscript) {
      setMatchStatus("none");
      setMatches([]);
      return;
    }

    let allMatches: Match[] = [];
    let best: Match = { option: "", percentage: 0 };
    const MATCH_THRESHOLD = 40.0;

    for (const option of phrases) {
      const cleanedOption = normalizeJa(option);
      if (!cleanedOption) continue;
      const dist = levenshteinDistance(cleanedTranscript, cleanedOption);
      const maxLen = Math.max(cleanedTranscript.length, cleanedOption.length);
      const sim = ((maxLen - dist) / maxLen) * 100;
      if (sim >= MATCH_THRESHOLD) {
        const m = { option, percentage: sim };
        allMatches.push(m);
        if (sim > best.percentage) best = m;
      }
    }

    allMatches.sort((a, b) => b.percentage - a.percentage);
    setMatches(allMatches);

    if (best.percentage > 0) {
      setMatchStatus("match");
      setFieldValue(targetKey, best.option);
      setStatusMsg(`「${best.option}」を記録しました`);
      advanceFlow(targetKey, { ...valuesRef.current, [targetKey]: { ...(valuesRef.current[targetKey] || {}), value: best.option } });
    } else {
      setMatchStatus("no-match");
      setStatusMsg("候補に一致しませんでした");
    }
  };

  // Applies a checkbox answer ("よし"/"なし" etc.) to `field`, advancing the flow.
  const answerCheckbox = (field: Field, rawFinal: string) => {
    const currentKey = field.field_key;
    const cleaned = normalizeAnswer(rawFinal);
    if (AFFIRMATIVE.test(cleaned) || normalizeJa(rawFinal) === normalizeJa(field.field_label)) {
      setFieldValue(currentKey, true);
      setStatusMsg(`${field.field_label}: チェックしました`);
      advanceFlow(currentKey, { ...valuesRef.current, [currentKey]: { ...(valuesRef.current[currentKey] || {}), value: true } });
    } else if (NEGATIVE.test(cleaned)) {
      setFieldValue(currentKey, false);
      setStatusMsg(`${field.field_label}: チェックを外しました`);
      advanceFlow(currentKey, { ...valuesRef.current, [currentKey]: { ...(valuesRef.current[currentKey] || {}), value: false } });
    } else {
      setStatusMsg("「よし」「なし」などで回答してください");
    }
  };

  // The global 「問題なし」 (tapped or spoken on 食べ残し) = everything is fine:
  // 完食 (kanshoku) and 問題なし are checked on 食べ残し, and every category
  // after 食べ残し (in 表示順) gets its own 「なし」 — whatever was picked
  // there before is cleared. A category with no 「なし」 option is just
  // cleared. Then the record is saved right away — no separate 保存 press.
  // Tapped or spoken, it's the same: the screen stays on 食べ残し (no move to
  // the next category). Saving ends the voice flow, as 保存 always does.
  // (An issue picked afterwards unchecks 問題なし — see applyPickRules.)
  const applyNoIssues = (viaVoice = false) => {
    if (savingRecordRef.current) return;
    const groups = getGroupTargetFields();
    const tabenokoshi = groups.find((g) => g.field_key === "__tabenokoshi")!;
    const idx = pickerFields.findIndex((f) => f.field_key === tabenokoshi.field_key);
    const following = pickerFields
      .slice(idx + 1)
      .map((f) => groups.find((g) => g.field_key === f.field_key))
      .filter((g): g is GroupTargetField => !!g);
    const next = { ...valuesRef.current };
    // Clear every 食べ残し choice and every choice in the categories after it…
    for (const g of [tabenokoshi, ...following]) {
      for (const leaf of groupLeafOptions(g.options)) clearLeaf(leaf, next);
    }
    // …then 完食 + 問題なし, and each following category's own 「なし」.
    next.kanshoku = { ...(next.kanshoku || {}), value: true };
    next[NO_ISSUES_KEY] = { ...(next[NO_ISSUES_KEY] || {}), value: true };
    for (const g of following) {
      const none = noneOptionOf(g);
      if (none) setLeaf(none, next);
      passedKeysRef.current.add(g.field_key);
    }
    valuesRef.current = next;
    setValues(next);

    if (viaVoice) setMatchStatus("match");

    // Save now (stays on 食べ残し). handleSaveRecord reads valuesRef, which
    // already holds everything, and ends the voice flow.
    void handleSaveRecord(`✅ 「${NO_ISSUES_LABEL}」— すべて問題なしで保存しました`);
  };

  // Choices shown on screen for the active Target Field when it's a click-choice
  // picker (every category from the master) — empty for any other focus.
  const activeTargetChoices = (): string[] => {
    const key = focusKeyRef.current;
    const group = getGroupTargetFields().find((g) => g.field_key === key);
    if (group) return groupAllOptions(group.options).map((o) => o.label);
    return [];
  };

  // Records a spoken answer for the active click-choice Target Field exactly as
  // tapping that choice would, then moves the flow on. Returns false if the
  // utterance isn't one of its choices.
  const answerTargetChoice = (rawFinal: string): boolean => {
    const activeGroup = getGroupTargetFields().find((g) => g.field_key === focusKeyRef.current);
    if (activeGroup?.multiple && NEXT_FIELD_COMMAND.test(normalizeJa(rawFinal))) {
      proceedToNextTargetField(activeGroup.field_key);
      return true;
    }
    if (activeGroup?.field_key === "__tabenokoshi" && NO_ISSUES_COMMAND.test(normalizeJa(rawFinal))) {
      applyNoIssues(true);
      return true;
    }
    // 体調 (multiple choice): every option named is added to what's already
    // picked — several can be said at once — and 「…取り消し」 unselects. The
    // flow stays on this field until 次へ, or until 「なし」 is picked.
    if (activeGroup?.multiple) {
      const folded = foldChoiceText(rawFinal);
      const removing = MULTI_REMOVE_SUFFIX.test(folded);
      const spoken = removing ? folded.replace(MULTI_REMOVE_SUFFIX, "") : rawFinal;
      const all = groupAllOptions(activeGroup.options);
      // This field stays open for more answers, so the same words must be
      // accepted again (a retry after a miss, or re-picking an option that was
      // tapped off). Repeats are harmless here: voice only sets, never toggles.
      lastFinalRef.current = "";
      const labels = matchVoiceChoicesMulti(spoken, all.map((o) => o.label));
      if (!labels.length) return false;
      const picked = labels.map((l) => all.find((o) => o.label === l)!);
      const leaves = picked.filter((o) => !o.next);
      // Only a parent (体調他) named: ask for one of its follow-ups.
      if (!leaves.length) {
        const parent = picked[0];
        lastFinalRef.current = "";
        setStatusMsg(`${activeGroup.field_label}: 「${parent.label}」— ${parent.next!.map((n) => n.label).join("・")} から選んでください`);
        return true;
      }
      let next = valuesRef.current;
      for (const o of leaves) {
        if (!removing) {
          next = { ...next };
          applyPickRules(activeGroup, o, next);
        }
        next = setMultiGroupOption(o, !removing, next);
      }
      valuesRef.current = next;
      setValues(next);
      setMatchStatus("match");
      const names = leaves.map((o) => `「${o.label}」`).join("");
      // 「なし」 picked: it clears every other choice here, so the field is
      // answered — move on, same as tapping it.
      const none = leaves.find(isNoneOption);
      if (!removing && none && isGroupOptionSelected(none, next)) {
        setStatusMsg(`${activeGroup.field_label}: ${names}を記録しました`);
        continueVoiceFlow();
        advanceAfterSelection(activeGroup.field_key, next);
        return true;
      }
      setStatusMsg(
        `${activeGroup.field_label}: ${names}を${removing ? "外しました" : "記録しました"}（続けて選択できます・「次へ」で次の項目へ）`
      );
      return true;
    }
    const choice = matchVoiceChoice(rawFinal, activeTargetChoices());
    if (!choice) return false;
    const key = focusKeyRef.current;
    const group = getGroupTargetFields().find((g) => g.field_key === key);
    if (group) {
      const option = groupAllOptions(group.options).find((o) => o.label === choice)!;
      if (group.field_key === "__tabenokoshi" && option.key === NO_ISSUES_KEY) {
        applyNoIssues(true);
        return true;
      }
      selectGroupOption(group, option, true);
      if (option.next) {
        lastFinalRef.current = "";
        setStatusMsg(`${group.field_label}: 「${option.label}」— ${option.next.map((n) => n.label).join("・")} から選んでください`);
      } else if (!group.multiple) {
        // Moves on to the next item whether or not the voice question flow
        // is running (with the mic simply left on, too).
        setMatchStatus("match");
        continueVoiceFlow();
        advanceAfterSelection(key, valuesRef.current);
      }
      return true;
    }
    const next = { ...valuesRef.current, [key]: { ...(valuesRef.current[key] || {}), value: choice } };
    valuesRef.current = next;
    setValues(next);
    setMatchStatus("match");
    setStatusMsg(`「${choice}」を記録しました`);
    advanceFlow(key, next);
    return true;
  };

  // When an answer is expected (a choice, or a focused checkbox field's
  // yes/no) and the recognizer's top guess isn't one but a lower-ranked
  // alternative is, use that alternative. Otherwise the top guess stands.
  const pickAnswerAlternative = (top: string, alternatives: string[]): string => {
    if (!alternatives.length) return top;
    // Dictating a comment: take the words as heard, not a choice-shaped guess.
    if (commentModeRef.current) return top;
    // A category name is a command of its own — don't swap it for an
    // alternative that happens to sound like one of the current choices.
    if (matchCategoryName(top, getGroupTargetFields(), true)) return top;
    let isAnswer: ((t: string) => boolean) | null = null;
    if (activeTargetChoices().length) {
      const choices = activeTargetChoices();
      const multi = getGroupTargetFields().find((g) => g.field_key === focusKeyRef.current)?.multiple;
      isAnswer = (t) =>
        (multi ? matchVoiceChoicesMulti(t, choices).length > 0 : matchVoiceChoice(t, choices) !== null) ||
        NEXT_FIELD_COMMAND.test(normalizeJa(t));
    } else if (fields.find((f) => f.field_key === focusKeyRef.current)?.field_type === "checkbox") {
      isAnswer = isCheckboxAnswer;
    }
    if (!isAnswer || isAnswer(top)) return top;
    return alternatives.find(isAnswer) ?? top;
  };

  // Where a spoken comment goes for the item in focus (same column the comment
  // box shows), or null when there's no comment box (no patient, or a category
  // with コメント入力 off in マスター).
  const voiceCommentTarget = (): { targetKey: string; label: string } | null => {
    if (!selectedPatientRef.current) return null;
    const key = focusKeyRef.current;
    const group = getGroupTargetFields().find((g) => g.field_key === key);
    if (group && group.comment === false) return null;
    const targetKey = group ? group.anchorKey : key;
    const label = group ? group.field_label : fields.find((f) => f.field_key === targetKey)?.field_label;
    if (!targetKey || !label || label === PATIENT_SELECT_FIELD_LABEL) return null;
    return { targetKey, label };
  };

  // Appends spoken text to the comment (自由入力) of the item in focus — never
  // replacing what's already there. Returns false when there's nowhere to put it.
  const appendVoiceComment = (text: string): boolean => {
    const comment = text.trim();
    const target = voiceCommentTarget();
    if (!comment || !target) return false;
    const { targetKey, label } = target;
    const prev = valuesRef.current[targetKey]?.comment ?? "";
    const joined = prev && !/[。．.！？!?\s]$/.test(prev) ? `${prev}。${comment}` : `${prev}${comment}`;
    const next = { ...valuesRef.current, [targetKey]: { ...(valuesRef.current[targetKey] || {}), comment: joined } };
    valuesRef.current = next;
    setValues(next);
    setStatusMsg(
      commentModeRef.current
        ? `💬 ${label} のコメントに追加しました（「コメント終了」で終了）`
        : `💬 ${label} のコメントに追加しました`
    );
    return true;
  };

  // 「コメント」: switch on comment dictation and bring the comment box into
  // view with the cursor at the end of what's already written.
  const startCommentDictation = (): boolean => {
    const target = voiceCommentTarget();
    if (!target) return false;
    setCommentModeOn(true);
    lastFinalRef.current = "";
    setStatusMsg(`💬 ${target.label} のコメント入力中 — 話した内容を追加します（「コメント終了」で終了）`);
    requestAnimationFrame(() => {
      const el = commentInputRef.current;
      if (!el) return;
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return true;
  };

  // Categories shown on this screen (same list and order as the pickers).
  const pickerCategories = (): GroupTargetField[] =>
    getGroupTargetFields().filter((g) => pickerFields.some((f) => f.field_key === g.field_key));

  // Opens `category` by voice: focuses it and announces its マスター name,
  // then keeps listening for its answer (the voice flow carries on from there).
  const switchToCategory = (category: GroupTargetField) => {
    flowPhaseRef.current = "field";
    goToField(category, "first");
  };

  const handleFinalTranscript = (text: string, alternatives: string[] = []) => {
    if (!text) return;
    const rawFinal = pickAnswerAlternative(text.trim(), alternatives);
    if (!rawFinal) return;

    const now = Date.now();
    if (rawFinal === lastFinalRef.current && now - lastFinalAtRef.current < DUPLICATE_FINAL_MS) return;
    // The same words again right after acting on them, with no new question
    // asked in between, are a re-delivered copy of that utterance — drop it
    // even if the flow has moved on (which resets lastFinalRef).
    const handledKey = foldChoiceText(rawFinal).replace(ANSWER_ENDING, "");
    const last = lastHandledRef.current;
    if (
      handledKey &&
      handledKey === last.text &&
      now - last.at < SAME_UTTERANCE_MS &&
      promptEndedAtRef.current <= last.at
    ) {
      return;
    }
    lastHandledRef.current = { text: handledKey, at: now };
    lastFinalRef.current = rawFinal;
    lastFinalAtRef.current = now;

    const low = rawFinal.toLowerCase();
    const spokenCommand = normalizeAnswer(rawFinal);

    // 「コメント」 on its own is a command — it opens comment dictation and is
    // never written into the comment itself.
    if (COMMENT_START_COMMAND.test(spokenCommand)) {
      if (!startCommentDictation()) setStatusMsg("この項目にはコメントを入力できません");
      return;
    }

    // While dictating a comment, every utterance is comment text — even one
    // that sounds like a choice (半分, なし…) — except 「コメント終了」 to stop,
    // and 保存.
    if (commentModeRef.current) {
      // 「…少なかったです。終了」 in one breath: the sentence is comment text
      // and the trailing 終了/完了 still ends dictation.
      const wholeEnd = COMMENT_END_COMMAND.test(spokenCommand.replace(POLITE_COMMAND_ENDING, ""));
      const trailingEnd = wholeEnd ? null : rawFinal.match(TRAILING_END_COMMAND);
      const endsDictation = wholeEnd || !!trailingEnd;
      if (endsDictation) {
        const before = trailingEnd?.[1]?.replace(/(コメント|こめんと)を?$/, "").trim();
        if (before) appendVoiceComment(before);
        setCommentModeOn(false);
        commentInputRef.current?.blur();
        setStatusMsg("💬 コメント入力を終了しました");
        // Tell the user what to answer next: this category again if it's
        // still unanswered, otherwise the next unanswered one.
        announceCurrentOrNext();
        return;
      }
      if (!/^(保存|ほぞん|save)$/.test(low)) {
        if (!appendVoiceComment(rawFinal)) {
          setCommentModeOn(false);
          setStatusMsg("この項目にはコメントを入力できません");
        }
        return;
      }
    }

    if (/^(保存|ほぞん|save)$/.test(low)) {
      handleSaveRecord();
      return;
    }

    // 「終了」「完了」 outside dictation: a command, not comment text —
    // announce the category to answer now.
    if (END_COMMAND.test(spokenCommand.replace(POLITE_COMMAND_ENDING, ""))) {
      announceCurrentOrNext();
      return;
    }

    if (PHOTO_UPLOAD_COMMAND.test(normalizeJa(rawFinal))) {
      handlePhotoButtonClick();
      setStatusMsg("📷 カメラを起動しました");
      return;
    }

    // 「戻る」「次へ」: the same as pressing the 戻る / 次へ buttons — unless
    // the current category has a choice by that exact name, which wins.
    {
      const navWord = spokenCommand.replace(/[.]+$/, "").replace(NAV_POLITE_ENDING, "");
      const isBack = BACK_NAV_COMMAND.test(navWord);
      const isNext = NEXT_NAV_COMMAND.test(navWord);
      const isChoice = activeTargetChoices().some((c) => foldChoiceText(c) === foldChoiceText(navWord));
      if ((isBack || isNext) && !isChoice) {
        const nav = stepNavRef.current;
        if (!nav.shown) {
          setStatusMsg(selectedPatientRef.current ? "この画面では「戻る」「次へ」は使えません" : "先に利用者を選択してください");
          return;
        }
        if (isBack ? !nav.canGoBack : !nav.canGoNext) {
          setStatusMsg(isBack ? "これより前の項目はありません" : "これより後の項目はありません（保存は「保存」）");
          return;
        }
        // A spoken command keeps the voice flow going (the next category is
        // announced), as with any other answer given by voice.
        continueVoiceFlow();
        if (isBack) nav.back();
        else nav.next();
        return;
      }
    }

    // A clear "よし"/"なし"-style answer to a focused checkbox field is exactly
    // that — handle it before the date/field-switch/patient checks below, which
    // could otherwise claim it (e.g. "なし" partially matching a label like
    // "問題なし" and switching fields instead of answering).
    const focusedField = fields.find((f) => f.field_key === focusKeyRef.current);
    if (focusedField?.field_type === "checkbox" && selectedPatientRef.current && isCheckboxAnswer(rawFinal)) {
      answerCheckbox(focusedField, rawFinal);
      return;
    }

    // 「コメント …」 explicitly dictates a comment (appended, never replacing).
    if (/^コメント/.test(rawFinal)) {
      if (!appendVoiceComment(rawFinal.replace(/^コメント[:：]?\s*/, ""))) {
        setStatusMsg("この項目にはコメントを入力できません");
      }
      return;
    }

    // Saying a category's name (from マスター) opens that category. Exact
    // names are checked before the current category's choices — unless the
    // name is also one of those choices word for word, which then wins.
    if (selectedPatientRef.current && pickerFields.length) {
      const exactCategory = matchCategoryName(rawFinal, pickerCategories(), true);
      const choices = activeTargetChoices().map(foldChoiceText);
      const spoken = foldChoiceText(rawFinal).replace(ANSWER_ENDING, "");
      if (exactCategory && !choices.includes(spoken)) {
        switchToCategory(exactCategory);
        return;
      }
    }

    // Same for an answer naming one of the choices shown for the active
    // click-choice Target Field (食べ残し / 体調 / うけとり) — e.g. "半分" answers
    // 食べ残し rather than jumping to the hidden 半分 column field. Only a short
    // answer counts; a sentence falls through and is rejected below.
    if (selectedPatientRef.current && answerTargetChoice(rawFinal)) return;

    // A slightly misheard category name (not any of the current choices).
    if (selectedPatientRef.current && pickerFields.length) {
      const nearCategory = matchCategoryName(rawFinal, pickerCategories(), false);
      if (nearCategory) {
        switchToCategory(nearCategory);
        return;
      }
    }

    // Date commands take priority over Target Field dictation — the 記録日/対象年月
    // field sits outside the fields list (it's not voice-selectable via bestFieldMatch),
    // so recognizing it here is the only way to reach it by voice. This is checked
    // against the whole utterance only, so a sentence dictated into some other field
    // that merely happens to contain a date fragment won't trigger it.
    const spokenDate = parseSpokenDate(rawFinal);
    if (spokenDate) {
      if (screenKeyRef.current === "daily_status" && spokenDate.date) {
        setRecordDate(spokenDate.date);
        setStatusMsg(`📅 記録日を ${spokenDate.date} に設定しました`);
      } else if (screenKeyRef.current === "monthly_report" && spokenDate.month) {
        setYearMonth(spokenDate.month);
        setStatusMsg(`📅 対象年月を ${spokenDate.month} に設定しました`);
      }
      return;
    }

    // Target User by voice — checked before Target Field matching, so a short
    // name after 利用者 (e.g. 「利用者 田中」) can't be mistaken for a field label.
    const patientVoiceMatch = rawFinal.match(
      /^(利用者|患者|patient|patid|pat_id)\s*[:：]?\s*(.+)$/i
    );
    const currentFocusField = fields.find((f) => f.field_key === focusKeyRef.current);
    const isPatientSelectFieldFocused = currentFocusField?.field_label === PATIENT_SELECT_FIELD_LABEL;
    // With no patient selected yet, nothing else can be answered, so any
    // utterance that isn't a Target Field name is taken as a patient search —
    // including kanji names (山田太郎), which is how the recognizer usually
    // writes them. Once a patient is selected, a spoken pat_id (digits only)
    // still switches patients, unless the focused field takes typed/dictated
    // input (number or text), where digits are that field's answer.
    const fieldSwitchTarget = bestFieldMatch(rawFinal, pickerFields.length ? (pickerFields as unknown as Field[]) : fields);
    const impliedPatientShortcut = selectedPatientRef.current
      ? isSpokenIdOnly(rawFinal) && currentFocusField?.field_type !== "number" && currentFocusField?.field_type !== "text"
      : !fieldSwitchTarget || isLikelyPatientShortcut(rawFinal);
    // Saying a field name while parked on 利用者選択 still jumps to that field.
    if (patientVoiceMatch || impliedPatientShortcut || (isPatientSelectFieldFocused && !fieldSwitchTarget)) {
      const patientText = patientVoiceMatch
        ? patientVoiceMatch[2]?.trim() ?? ""
        : rawFinal.trim();
      if (!patientText) {
        setStatusMsg("利用者を指定してください（例: やまだたろう / 12345）");
        return;
      }
      // Only the "利用者選択" field wires the matched patient back into its own value.
      patientFieldVoiceKeyRef.current = isPatientSelectFieldFocused ? focusKeyRef.current : null;
      setIsSearching(true);
      patientSelectSourceRef.current = "voice";
      setPatientVoiceText(patientText);
      setPatientVoiceRequestId((id) => id + 1);
      setStatusMsg(`利用者検索: ${patientText}`);
      return;
    }

    // On a screen with Target Field entries (うけとり / 食べ残し / 体調), voice
    // only fills in answers: saying a category name never switches the screen
    // to another section (the screen stays where it is while speaking), and a
    // spoken word that happens to name one of the hidden report columns (メモ,
    // 半分, 完食, …) never becomes the displayed Target Field. If that column
    // belongs to the current field, it's taken as the answer (完食 → なし, …).
    // Anything else said here — a sentence, or one that merely contains a
    // column name — is not an answer and is ignored (never written into the
    // comment unless comment dictation was asked for).
    if (pickerFields.length) {
      const hiddenMatch = bestFieldMatch(rawFinal, fields);
      // Only the column name said on its own (not inside a sentence) counts.
      const saidExactly =
        hiddenMatch &&
        fieldMatchCandidates(hiddenMatch.field_label).some(
          (c) => foldChoiceText(c) === foldChoiceText(rawFinal).replace(ANSWER_ENDING, "")
        );
      if (hiddenMatch && saidExactly) {
        const activeGroup = getGroupTargetFields().find((g) => g.field_key === focusKeyRef.current);
        // Only a column that exactly one option saves into (完食 → なし, …);
        // a category's own column is shared by all its options.
        const leaves = activeGroup ? groupLeafOptions(activeGroup.options).filter((o) => o.key === hiddenMatch.field_key) : [];
        const leaf = leaves.length === 1 ? leaves[0] : undefined;
        if (leaf && selectedPatientRef.current && answerTargetChoice(leaf.label)) return;
      }
      // Not an answer: say so, and leave the comment untouched. Comments are
      // only written when asked for (「コメント」 dictation / 「コメント …」).
      setStatusMsg(`「${rawFinal}」は候補に一致しませんでした（コメントは「コメント」と言ってから話してください）`);
      return;
    }

    // Switching the Target Field by voice takes priority over any other interpretation,
    // so saying a field name always jumps there — even while parked on "利用者選択"
    // (which would otherwise swallow every utterance as a patient search).
    const matchedField = bestFieldMatch(rawFinal, fields);
    if (matchedField && matchedField.field_key !== focusKeyRef.current) {
      setIsSearching(true);
      setFocusKey(matchedField.field_key);
      focusKeyRef.current = matchedField.field_key;
      setStatusMsg(`➡ ${matchedField.field_label} に切り替えました`);
      setMatchStatus("none");
      setMatches([]);
      setIsSearching(false);
      return;
    }

    const currentKey = focusKeyRef.current;
    const field = fields.find((f) => f.field_key === currentKey);
    if (!field) return;

    if (field.field_type === "checkbox") {
      answerCheckbox(field, rawFinal);
      return;
    }

    if (field.field_type === "number") {
      // Try digits the recognizer already transcribed as numerals first (incl.
      // fullwidth), then fall back to digit-by-digit readings like "まる"/"れい"/
      // kanji numerals (same convention used for pat_id — see normalizeSpokenDigits).
      const plainDigits = normalizeJa(rawFinal).replace(/[^0-9.\-]/g, "");
      const numeric = plainDigits || normalizeSpokenDigits(rawFinal);
      if (numeric && !Number.isNaN(Number(numeric))) {
        setFieldValue(currentKey, Number(numeric));
        setStatusMsg(`${field.field_label} に ${numeric} を入力しました`);
        advanceFlow(currentKey, { ...valuesRef.current, [currentKey]: { ...(valuesRef.current[currentKey] || {}), value: Number(numeric) } });
      } else {
        setStatusMsg("数字で回答してください");
      }
      return;
    }

    if (field.field_type === "text" || field.field_type === "preset") {
      if (field.phrases?.length) {
        checkMatchAgainstPhrases(rawFinal, field.phrases, currentKey);
      } else {
        setFieldValue(currentKey, rawFinal);
        setStatusMsg(`${field.field_label} に入力しました`);
        advanceFlow(currentKey, { ...valuesRef.current, [currentKey]: { ...(valuesRef.current[currentKey] || {}), value: rawFinal } });
      }
      return;
    }
  };

  const handleSaveRecord = async (successMsg = "✅ 保存しました") => {
    if (savingRecordRef.current) return;
    // Saving ends the voice session: stop the mic, recognition and any
    // voice-over right away (whether 保存 was tapped or spoken), and leave
    // them off afterwards. The user taps the mic again to resume.
    endVoiceFlow();
    const patient = selectedPatientRef.current;
    if (!patient) {
      setStatusMsg("❌ 利用者が選択されていません");
      return;
    }
    const screen = screenKeyRef.current;
    const baseParams =
      screen === "daily_status"
        ? { screen_key: screen, patient_id: patient.id, record_date: recordDateRef.current }
        : { screen_key: screen, patient_id: patient.id, record_year_month: yearMonthRef.current };

    // 配食者名 (report's daily "delivery person" column) isn't a picker field —
    // it's always the logged-in user, stamped on save.
    const payloadValues =
      screen === "daily_status"
        ? { ...valuesRef.current, delivery_person: { value: user?.username || "" } }
        : valuesRef.current;

    savingRecordRef.current = true;
    setSavingRecord(true);
    try {
      await saveStatusRecord({ ...baseParams, values: payloadValues });

      // Pending previews are only actually uploaded once the record itself has saved.
      const toUpload = pendingPhotosRef.current;
      if (toUpload.length > 0) {
        // Uploaded and attached to the record now. The thumbnails go, but
        // their space is kept so the strip keeps its size (no layout shift
        // after 保存).
        await uploadStatusPhotos({ ...baseParams, files: toUpload.map((p) => p.file) });
        savedPhotosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
        setSavedPhotos(toUpload);
        setPendingPhotos([]);
        setStatusMsg(`${successMsg}（写真${toUpload.length}枚を含む）`);
      } else {
        setStatusMsg(successMsg);
      }

      setMatches([]);
      setMatchStatus("none");
      setTranscript("");
      lastFinalRef.current = "";
    } catch (e) {
      console.error("save failed", e);
      const detail = e instanceof Error ? e.message : "";
      setStatusMsg(detail ? `❌ 保存に失敗しました（${detail}）` : "❌ 保存に失敗しました");
    } finally {
      savingRecordRef.current = false;
      setSavingRecord(false);
    }
  };

  return (
    <div className={styles.wrapper}>
      {/* Always shown so QR読取 is available right after login; the rest
          of the toolbar only applies once a patient is selected. */}
      <div className={styles.scopeBar}>
        <div className={styles.scopeBarControls}>
          {selectedPatient && (<>
          <div className={`d-flex gap-2 ${styles.screenTabs}`}>
            {SCREENS.map((s) => (
              <button
                key={s.key}
                type="button"
                // 月次報告 is hidden from view; its screen and logic are left as they are.
                hidden={s.key === "monthly_report"}
                className={`btn btn-sm ${styles.toolbarBtn} ${styles.toolbarTab} ${screenKey === s.key ? "btn-primary" : "btn-outline-primary"}`}
                aria-pressed={screenKey === s.key}
                onClick={() => setScreenKey(s.key)}
              >
                {s.label}
              </button>
            ))}
          </div>
          {screenKey === "daily_status" ? (
            <JaDateInput
              className={`form-control form-control-sm ${styles.toolbarBtn}`}
              maxWidth={250}
              wrapperClassName={styles.dateBox}
              short={isPhone}
              value={recordDate}
              onChange={setRecordDate}
            />
          ) : (
            <JaMonthInput
              className="form-control form-control-sm"
              value={yearMonth}
              onChange={setYearMonth}
            />
          )}
          <button
            type="button"
            className={`btn btn-sm btn-outline-primary ${styles.photoUploadBtn} ${styles.toolbarBtn} ${styles.secondaryBtn}`}
            onClick={handlePhotoButtonClick}
            aria-label="写真追加"
            title="写真追加"
          >
            <CameraFill size="1em" />
            <span className={styles.btnLabel}>写真追加</span>
          </button>
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            className="d-none"
            onChange={(e) => handlePhotoFilesSelected(e.target.files)}
          />
          </>)}
          <button
            type="button"
            className={`btn btn-sm btn-outline-primary ${styles.photoUploadBtn} ${styles.toolbarBtn} ${styles.secondaryBtn}`}
            onClick={() => setQrOpen(true)}
            disabled={isSearching}
            aria-label="QR読取"
            title="QR読取"
          >
            <QrCodeScan size="1em" />
            <span className={styles.btnLabel}>QR読取</span>
          </button>
          {/* 保存: always shown at the right end of the toolbar and can be
              pressed at any time (only not while a save is in progress). */}
          {selectedPatient && (
            <button
              type="button"
              className={`btn btn-success ms-auto px-4 ${styles.photoUploadBtn} ${styles.toolbarBtn} ${styles.primaryBtn}`}
              onClick={() => handleSaveRecord()}
              disabled={savingRecord}
              aria-busy={savingRecord}
            >
              {/* While saving only the icon turns into a same-size spinner; the
                  label stays 「保存」, so the button never changes size. */}
              {savingRecord
                ? <Spinner key="saving-spinner" animation="border" size="sm" className={styles.saveSpinner} />
                : <FloppyFill key="save-icon" size="1em" />}
              <span>保存</span>
            </button>
          )}
        </div>

        {selectedPatient && (pendingDisplay.length > 0 || savedPhotos.length > 0) && (
          <div className={styles.photoStrip}>
            {/* After 保存 the uploaded photo's thumbnail goes away, but its
                space is kept (empty) so nothing below moves up. */}
            {savedPhotos.map((photo) => (
              <div key={`saved-${photo.id}`} className={styles.photoThumb} style={{ visibility: "hidden" }} aria-hidden="true" />
            ))}
            {pendingDisplay.map((photo, i) => (
              <div
                key={photo.id}
                className={`${styles.photoThumb} ${styles.photoThumbPending}`}
                onClick={() => setLightboxIndex(i)}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={photo.url} alt={photo.original_filename || "写真"} />
                <span className={styles.photoThumbPendingBadge}>未保存</span>
                <button
                  type="button"
                  className={styles.photoThumbDelete}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRemovePendingPhoto(photo);
                  }}
                  title="削除"
                >
                  <Trash size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {cameraOpen && (
        <CameraCapture
          onConfirm={handleCameraConfirm}
          onClose={() => setCameraOpen(false)}
          onFallbackToFile={handlePickFromFile}
        />
      )}

      {qrOpen && <QRScanner onScan={handleQrScan} onClose={() => setQrOpen(false)} />}

      {lightboxIndex !== null && (
        <PhotoLightbox
          photos={pendingDisplay}
          index={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onIndexChange={setLightboxIndex}
          onDelete={handleRemovePendingPhoto}
        />
      )}

      <div className={styles.targetBox}>
        <PatientSelector
          externalVoiceText={patientVoiceText}
          externalVoiceRequestId={patientVoiceRequestId}
          onManualSelect={(patient) => {
            // Same as QR: re-picking the patient already selected doesn't
            // change the selection, so don't leave a mark behind.
            if (patient.id !== selectedPatientRef.current?.id) patientSelectSourceRef.current = "manual";
          }}
          onExternalVoiceResult={({ matched, message, patient }) => {
            setIsSearching(false);
            // A voice search that found no one mustn't leave its "voice"
            // mark behind for a later manual pick to inherit.
            // Same for one that matched the patient already selected (the
            // selection doesn't change, so the effect that consumes it won't run).
            if (!matched || patient?.id === selectedPatientRef.current?.id) patientSelectSourceRef.current = null;
            setStatusMsg(matched ? `✅ ${message}` : `❌ ${message}`);
            const fieldKey = patientFieldVoiceKeyRef.current;
            if (fieldKey) {
              patientFieldVoiceKeyRef.current = null;
              if (matched && patient) setFieldValue(fieldKey, patient.name);
            }
          }}
        />

        {/* 戻る (left) / 次へ (right), under the 対象利用者 picker: move between
            the categories without clearing anything entered — see
            navigateToStep. */}
        {selectedPatient && navSteps.length > 0 && (
          <div className={styles.stepNav}>
            <button
              type="button"
              className={`btn btn-sm btn-outline-primary ${styles.photoUploadBtn} ${styles.toolbarBtn} ${styles.secondaryBtn} ${styles.stepNavBtn}`}
              onClick={goBackStep}
              disabled={!canGoBack}
            >
              <ChevronLeft size="1em" />
              <span>戻る</span>
            </button>
            <button
              type="button"
              className={`btn btn-sm btn-outline-primary ${styles.photoUploadBtn} ${styles.toolbarBtn} ${styles.secondaryBtn} ${styles.stepNavBtn}`}
              onClick={goNextStep}
              disabled={!canGoNext}
            >
              <span>次へ</span>
              <ChevronRight size="1em" />
            </button>
          </div>
        )}

        {!selectedPatient ? (
          <p style={{ textAlign: "center", color: "var(--secondary-text)", fontSize: "var(--text-fs)", marginTop: "0.5rem", marginBottom: 0 }}>
            マイクで利用者名・ふりがな・pat_id を話すか、上のリストから選択してください。
          </p>
        ) : (
          <div className={styles.choiceWrap}>
            {/* The 対象フィールド dropdown is hidden from view. The active Target
                Field (focusKey) is still driven by the voice flow, taps and
                spoken field names; its own question card is shown below. */}
            <div hidden>
            <label>対象フィールド</label>
            <div className={styles.fieldDropdown} ref={fieldMenuRef}>
              <button
                type="button"
                className={`${styles.fieldTrigger} ${fieldMenuOpen ? styles.fieldTriggerOpen : ""}`}
                onClick={() => setFieldMenuOpen((v) => !v)}
              >
                <span>{(focusField ?? focusGroupField)?.field_label ?? "選択してください"}</span>
                <ChevronDown
                  size={14}
                  className={`${styles.fieldChevron} ${fieldMenuOpen ? styles.fieldChevronOpen : ""}`}
                />
              </button>
              {fieldMenuOpen && (
                <div className={styles.fieldPanel}>
                  {pickerFields.map((f) => (
                    <button
                      key={f.field_key}
                      type="button"
                      className={`${styles.fieldOption} ${
                        f.field_key === focusKey ? styles.fieldOptionActive : ""
                      }`}
                      onClick={() => setFocusKey(f.field_key)}
                    >
                      {f.field_label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            </div>

            {/* Fixed-height area for the focused Target Field's input, so the
                panel stays the same size on every step (blank space is fine). */}
            <div className={styles.choiceArea}>
            {!isPatientSelectField && (
              <Fragment key={focusKey ?? "none"}>
                {focusGroupField && (
                  <div key={`group-${focusGroupField.field_key}`} className="card border-0 shadow-sm rounded-4 mt-1">
                    <div className="card-body">
                      <h6 className={`card-title d-flex align-items-center mb-1 ${styles.choiceTitle}`}>
                        <span className="badge bg-primary me-2 rounded-pill">🎯</span>
                        {focusGroupField.field_label}
                      </h6>
                      {/* --rows: rows shown (options + follow-ups, at least 5) so they
                          all fit without scrolling (see the CSS row height). */}
                      <div
                        className="list-group list-group-flush"
                        style={{ "--rows": Math.max(5, focusGroupField.options.reduce((n, o) => n + 1 + (o.next?.length ?? 0), 0)) } as React.CSSProperties}
                      >
                        {focusGroupField.options.map((o) => {
                          // A parent (体調他) only groups its follow-ups and records
                          // nothing itself, so it's never shown as picked — saying or
                          // tapping 風邪 highlights 風邪 alone.
                          const isSelected = !o.next && isGroupOptionSelected(o, values);
                          const isNoIssues = focusGroupField.field_key === "__tabenokoshi" && o.key === NO_ISSUES_KEY;
                          // Follow-up choices (e.g. 風邪 under 体調他) are always listed, so
                          // they can be picked without opening their parent first.
                          const showNext = !!o.next;
                          return (
                            <Fragment key={o.label}>
                              <button
                                type="button"
                                className={`list-group-item list-group-item-action border-0 px-0 py-0 d-flex align-items-center bg-transparent ${isSelected ? styles.choiceOptionSelected : ""}`}
                                aria-pressed={isSelected}
                                disabled={isNoIssues && savingRecord}
                                onClick={() => {
                                  if (isNoIssues) {
                                    applyNoIssues();
                                    return;
                                  }
                                  selectGroupOption(focusGroupField, o);
                                  // A single-choice pick answers the field, so move
                                  // on to the next one without needing 次へ. On a
                                  // multiple-choice field (体調), turning on 「なし」
                                  // does too — it clears the others, so nothing
                                  // more can be picked there.
                                  if (
                                    (!focusGroupField.multiple && !o.next) ||
                                    (focusGroupField.multiple && isNoneOption(o) && isGroupOptionSelected(o, valuesRef.current))
                                  ) {
                                    advanceAfterSelection(focusGroupField.field_key, valuesRef.current);
                                  }
                                }}
                              >
                                <span
                                  className={`badge ${isSelected ? "bg-success" : "bg-light text-dark"} me-2 rounded-pill`}
                                >
                                  {isSelected ? "✓" : "・"}
                                </span>
                                <span className={`fw-medium ${styles.choiceLabel} ${isSelected ? "text-success" : ""}`}>{o.label}</span>
                                {isSelected && <CheckCircle className={styles.choiceCheck} aria-hidden="true" />}
                              </button>
                              {showNext &&
                                o.next!.map((n) => {
                                  const isNextSelected = isGroupOptionSelected(n, values);
                                  return (
                                    <button
                                      key={n.label}
                                      type="button"
                                      className={`list-group-item list-group-item-action border-0 ps-4 pe-0 py-0 d-flex align-items-center bg-transparent ${isNextSelected ? styles.choiceOptionSelected : ""}`}
                                      aria-pressed={isNextSelected}
                                      onClick={() => {
                                        selectGroupOption(focusGroupField, n);
                                        if (!focusGroupField.multiple && !n.next) advanceAfterSelection(focusGroupField.field_key, valuesRef.current);
                                      }}
                                    >
                                      <span
                                        className={`badge ${isNextSelected ? "bg-success" : "bg-light text-dark"} me-2 rounded-pill`}
                                      >
                                        {isNextSelected ? "✓" : "・"}
                                      </span>
                                      <span className={`fw-medium ${styles.choiceLabel} ${isNextSelected ? "text-success" : ""}`}>{n.label}</span>
                                      {isNextSelected && <CheckCircle className={styles.choiceCheck} aria-hidden="true" />}
                                    </button>
                                  );
                                })}
                            </Fragment>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {/* Manual input, in addition to voice */}
                {focusField && !focusGroupField && focusField.field_type === "checkbox" && (() => {
                  const isChecked = values[focusField.field_key]?.value === true;
                  return (
                    <div
                      key={`checkbox-${focusField.field_key}-${isChecked}`}
                      className={`${styles.checkboxToggle} ${isChecked ? styles.checked : ""}`}
                      onClick={() => {
                        const newValue = !isChecked;
                        const key = focusField.field_key;
                        setFieldValue(key, newValue);
                        advanceAfterSelection(key, { ...valuesRef.current, [key]: { ...(valuesRef.current[key] || {}), value: newValue } });
                      }}
                    >
                      {isChecked ? <CheckCircleFill /> : <Circle />}
                      {isChecked ? "チェック済み" : "未チェック（クリックでチェック）"}
                    </div>
                  );
                })()}

                {focusField && !focusGroupField && focusField.field_type === "preset" && (() => {
                  const presetOptions: string[] = focusField.phrases ?? [];
                  if (!presetOptions.length) return null;
                  return (
                  <div key={`preset-${focusField.field_key}`} className="card border-0 shadow-sm rounded-4 mt-1">
                    <div className="card-body">
                      <h6 className={`card-title d-flex align-items-center mb-1 ${styles.choiceTitle}`}>
                        <span className="badge bg-primary me-2 rounded-pill">🎯</span>
                        {`${focusField.field_label} の候補（クリックで選択、${presetOptions.length}件）`}
                      </h6>
                      <div
                        className="list-group list-group-flush"
                        style={{ "--rows": Math.max(5, presetOptions.length) } as React.CSSProperties}
                      >
                        {presetOptions.map((p) => {
                          const isSelected = values[focusField.field_key]?.value === p;
                          return (
                            <button
                              key={p}
                              type="button"
                              className={`list-group-item list-group-item-action border-0 px-0 py-0 d-flex align-items-center bg-transparent ${isSelected ? styles.choiceOptionSelected : ""}`}
                              aria-pressed={isSelected}
                              onClick={() => {
                                const key = focusField.field_key;
                                setFieldValue(key, p);
                                const snapshot = { ...valuesRef.current, [key]: { ...(valuesRef.current[key] || {}), value: p } };
                                advanceAfterSelection(key, snapshot);
                              }}
                            >
                              <span
                                className={`badge ${isSelected ? "bg-success" : "bg-light text-dark"} me-2 rounded-pill`}
                              >
                                {isSelected ? "✓" : "・"}
                              </span>
                              <span className={`fw-medium ${styles.choiceLabel} ${isSelected ? "text-success" : ""}`}>{p}</span>
                              {isSelected && <CheckCircle className={styles.choiceCheck} aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                  );
                })()}

                {focusField && !focusGroupField && focusField.field_type === "text" && (
                  <div key={`text-${focusField.field_key}`} className="mt-1">
                    <label className="form-label mb-1">
                      値（手入力）
                    </label>
                    <textarea
                      className="form-control border-0 shadow-sm rounded-3"
                      rows={1}
                      value={manualText}
                      onChange={(e) => {
                        setManualText(e.target.value);
                        setFieldValue(focusField.field_key, e.target.value);
                      }}
                      onBlur={() => advanceFlow(focusField.field_key)}
                    />
                  </div>
                )}

              </Fragment>
            )}
            </div>

          </div>
        )}
      </div>

      {selectedPatient && commentKey && !isPatientSelectField && (
        <div
          key={`comment-${commentKey}`}
          className={`${styles.commentBox} ${commentMode ? styles.commentBoxActive : ""}`}
        >
          <label htmlFor="target-field-comment" className={styles.commentLabel}>
            <ChatLeftText size="1em" />
            コメント（自由入力）
            {commentMode && (
              <span className={styles.commentDictating}>
                <MicFill size="0.9em" aria-hidden="true" />
                音声入力中（「コメント終了」で終了）
              </span>
            )}
          </label>
          <textarea
            ref={commentInputRef}
            id="target-field-comment"
            className={styles.commentInput}
            rows={1}
            placeholder="ここに意見や補足を入力できます"
            value={values[commentKey]?.comment ?? ""}
            onChange={(e) => {
              const text = e.target.value;
              setValues((prev) => ({
                ...prev,
                [commentKey]: { ...(prev[commentKey] || {}), comment: text },
              }));
            }}
          />
        </div>
      )}

      {/* No transcript strip: the space goes to the choice list. The status
          message bar is hidden too; statusMsg is still set, just not shown. */}
      <div className={styles.controls}>
        <button
          className={`${styles.micButton} ${isListening ? styles.isListening : ""}`}
          onClick={isListening ? handleStopListening : () => void handleStartListening()}
          aria-label={isListening ? "リスニング停止" : "リスニング開始"}
          disabled={isSearching}
        >
          {isListening ? <StopFill size={28} /> : <MicFill size={28} />}
        </button>
        {isSearching && <p key="searching" className={`${styles.statusText} ${styles.statusTextFloat}`}>検索中…</p>}
      </div>

      {/* The 「候補 n 件…」 match alert is no longer shown: popping in under
          the mic after a voice answer shifted the whole screen. */}

    </div>
  );
}
