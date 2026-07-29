/**
 * Эдит-деск (MVP-скелет): сценарий по битам + per-beat footage queries.
 * Полная реализация — после калибровки footage-scout (Часть 1).
 */

import type { DeskFact } from "./agents.js";

export interface EditBeat {
  order: number;
  vo_text: string;
  vo_start_sec: number;
  vo_end_sec: number;
  footage_query: string;
  footage_note: string;
  needs_stat: boolean;
}

export interface EditPack {
  content_kind: "edit";
  subtype: "top_n" | "single_match" | "player_montage";
  title: string;
  hook: string;
  beats: EditBeat[];
  cta: string;
  verified_facts: DeskFact[];
  footage_risk_summary: string;
}

export async function runEditDesk(_opts: {
  topicId: number;
  topicTitle: string;
  seed?: Record<string, unknown>;
}): Promise<{ ok: boolean; reason?: string; pack?: EditPack }> {
  return {
    ok: false,
    reason: "edit_desk_not_ready — сначала калибровка footage-scout (Часть 1 Б2.4)",
  };
}
