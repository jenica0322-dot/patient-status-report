// Same-origin: Express serves Next + /api/* on one port (dev and prod).
export const API_BASE = "";

/** Patient picker row. id === mst_customer.pat_id when using external source. */
export interface Patient {
  id: number;
  name: string;
  created_at?: string | null;
  pat_id?: number | string;
  claim_pat_id?: number | string | null;
  corporation_flag?: number | string | null;
  corporation_id?: number | string | null;
  display_order_number?: number | string | null;
  customer_name?: string | null;
  customer_kana?: string | null;
  customer_sex?: string | null;
  customer_birthday?: string | null;
  customer_zip_code1?: string | null;
  customer_zip_code2?: string | null;
  customer_tel?: string | null;
  customer_address1?: string | null;
  customer_address2?: string | null;
  belong_area?: string | null;
  belong_area_name?: string | null;
  product_kind_code?: string | null;
}

export interface PatientArea {
  code: string;
  name: string;
}

export interface PatientsPage {
  items: Patient[];
  // null when the request opted out of the COUNT(*) query via `count: false`.
  total: number | null;
  page: number;
  limit: number;
  hasMore: boolean;
}

export type FetchPatientsParams = {
  page?: number;
  limit?: number;
  q?: string;
  belong_area?: string;
  // Skips the server's COUNT(*) query — `total` comes back null and `hasMore` becomes
  // an approximation (items.length === limit). Only safe when the caller doesn't need
  // an exact total/hasMore for this particular page (e.g. it already knows the page
  // count from an earlier request and is just fetching known pages in parallel).
  count?: false;
  // QR code targets only: customers with a tbl_delivery_Plan row from 2026-11-01
  // up to now (filtered server-side). Used by the 利用者QRコード tab.
  qrTargets?: true;
};

// ===== Patients (read-only from mst_customer when PATIENTS_DB_SOURCE=users) =====
export async function fetchPatients(params: FetchPatientsParams = {}): Promise<PatientsPage> {
  const search = new URLSearchParams();
  if (params.page != null) search.set("page", String(params.page));
  if (params.limit != null) search.set("limit", String(params.limit));
  if (params.q) search.set("q", params.q);
  if (params.belong_area) search.set("belong_area", params.belong_area);
  if (params.count === false) search.set("count", "0");
  if (params.qrTargets) search.set("qr_targets", "1");
  const qs = search.toString();
  const r = await fetch(`${API_BASE}/api/patients${qs ? `?${qs}` : ""}`, {
    cache: "no-store",
  });
  if (!r.ok) throw new Error("failed to load patients");
  return r.json();
}

export async function fetchPatientAreas(): Promise<PatientArea[]> {
  const r = await fetch(`${API_BASE}/api/patients/areas`, { cache: "no-store" });
  if (!r.ok) throw new Error("failed to load areas");
  return r.json();
}

export async function savePatient(patient: { id?: number; name: string }) {
  const r = await fetch(`${API_BASE}/api/patients`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patient),
  });
  if (!r.ok) throw new Error("failed to save patient");
  return r.json();
}

export async function deletePatient(id: number) {
  const r = await fetch(`${API_BASE}/api/patients/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error("failed to delete patient");
  return r.json();
}

// ===== Status fields (master data) =====
export async function fetchStatusFields(screenKey: string) {
  const r = await fetch(`${API_BASE}/api/status-fields?screen_key=${encodeURIComponent(screenKey)}`, {
    cache: "no-store",
  });
  if (!r.ok) throw new Error("failed to load fields");
  return r.json();
}

export async function saveStatusField(field: any) {
  const r = await fetch(`${API_BASE}/api/status-fields`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(field),
  });
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    throw new Error(body?.error || "failed to save field");
  }
  return r.json();
}

export async function deleteStatusField(screen_key: string, field_key: string) {
  const r = await fetch(`${API_BASE}/api/status-fields/${encodeURIComponent(screen_key)}/${encodeURIComponent(field_key)}`, {
    method: "DELETE",
  });
  if (!r.ok) throw new Error("failed to delete field");
  return r.json();
}

// ===== Status records (captured values) — patient_id stores pat_id =====
export async function saveStatusRecord(params: {
  screen_key: string;
  patient_id: number;
  record_date?: string; // 'YYYY-MM-DD'
  record_year_month?: string; // 'YYYY-MM'
  values: Record<string, any>;
}) {
  const r = await fetch(`${API_BASE}/api/status-records`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!r.ok) {
    let detail = "";
    try {
      detail = (await r.json())?.error || "";
    } catch {
      /* ignore */
    }
    throw new Error(detail ? `failed to save record (${r.status}): ${detail}` : `failed to save record (${r.status})`);
  }
  return r.json();
}

export async function fetchStatusRecords(params: {
  screen_key?: string;
  patient_id?: number;
  from?: string;
  to?: string;
  record_year_month?: string;
}) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") search.append(k, String(v));
  });
  const r = await fetch(`${API_BASE}/api/status-records?${search.toString()}`, {
    cache: "no-store",
  });
  if (!r.ok) throw new Error("failed to load records");
  return r.json();
}

export function patientReportExportUrl(patientId: number, yearMonth: string) {
  return `${API_BASE}/api/status-report/export?patient_id=${patientId}&year_month=${encodeURIComponent(yearMonth)}`;
}

export function patientReportExportPdfUrl(patientId: number, yearMonth: string) {
  return `${API_BASE}/api/status-report/export-pdf?patient_id=${patientId}&year_month=${encodeURIComponent(yearMonth)}`;
}

// ===== Photos (attached to a status_records row) =====
export interface StatusPhoto {
  id: number;
  url: string;
  original_filename?: string | null;
  created_at?: string;
  record_date?: string | null;
  record_year_month?: string | null;
}

export async function uploadStatusPhotos(params: {
  screen_key: string;
  patient_id: number;
  record_date?: string;
  record_year_month?: string;
  files: File[];
}): Promise<{ record_id: number; photos: StatusPhoto[] }> {
  const fd = new FormData();
  fd.append("screen_key", params.screen_key);
  fd.append("patient_id", String(params.patient_id));
  if (params.record_date) fd.append("record_date", params.record_date);
  if (params.record_year_month) fd.append("record_year_month", params.record_year_month);
  params.files.forEach((file) => fd.append("photos", file));

  const r = await fetch(`${API_BASE}/api/status-records/photos`, {
    method: "POST",
    body: fd,
  });
  if (!r.ok) {
    let detail = "";
    try {
      detail = (await r.json())?.error || "";
    } catch {
      /* ignore */
    }
    throw new Error(detail || "failed to upload photos");
  }
  return r.json();
}

export async function fetchRecordPhotos(params: {
  screen_key: string;
  patient_id: number;
  record_date?: string;
  record_year_month?: string;
}): Promise<StatusPhoto[]> {
  const search = new URLSearchParams();
  search.set("screen_key", params.screen_key);
  search.set("patient_id", String(params.patient_id));
  if (params.record_date) search.set("record_date", params.record_date);
  if (params.record_year_month) search.set("record_year_month", params.record_year_month);
  const r = await fetch(`${API_BASE}/api/status-records/photos?${search.toString()}`, {
    cache: "no-store",
  });
  if (!r.ok) throw new Error("failed to load photos");
  return r.json();
}

export async function fetchReportPhotos(patientId: number, yearMonth: string): Promise<StatusPhoto[]> {
  const r = await fetch(
    `${API_BASE}/api/status-report/photos?patient_id=${patientId}&year_month=${encodeURIComponent(yearMonth)}`,
    { cache: "no-store" }
  );
  if (!r.ok) throw new Error("failed to load report photos");
  return r.json();
}

export async function deleteStatusPhoto(id: number) {
  const r = await fetch(`${API_BASE}/api/photos/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error("failed to delete photo");
  return r.json();
}

// ===== Report =====
export async function fetchPatientReport(patientId: number, yearMonth: string) {
  const r = await fetch(
    `${API_BASE}/api/status-report?patient_id=${patientId}&year_month=${encodeURIComponent(yearMonth)}`,
    { cache: "no-store" }
  );
  if (!r.ok) {
    let detail = "";
    try {
      const body = await r.json();
      detail = body?.detail || body?.error || "";
    } catch {
      /* ignore */
    }
    throw new Error(
      detail
        ? `failed to load report (${r.status}): ${detail}`
        : `failed to load report (${r.status})`
    );
  }
  return r.json();
}
