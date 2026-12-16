import type { IncomingHttpHeaders } from "node:http";
import type { RequestCMCD } from "../domain/streams.js";

function parseCmcdPairs(raw: string): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  const regex = /([a-zA-Z0-9._-]+)(?:=("([^"]*)"|([^,]*)))?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const key = match[1];
    if (!key) continue;
    if (match[2] === undefined) {
      result[key] = true;
    } else {
      result[key] = match[3] ?? match[4] ?? "";
    }
  }
  return result;
}

function num(val: string | boolean | undefined): number | undefined {
  if (typeof val !== "string" || val === "") return undefined;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function str(val: string | boolean | undefined): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function extractCmcd(url: URL, headers: IncomingHttpHeaders): RequestCMCD | undefined {
  const parts: string[] = [];
  const queryCmcd = url.searchParams.get("CMCD");
  if (queryCmcd) parts.push(queryCmcd);

  for (const h of ["cmcd-object", "cmcd-request", "cmcd-session", "cmcd-status"]) {
    const val = headers[h];
    if (typeof val === "string" && val.trim()) parts.push(val.trim());
    else if (Array.isArray(val) && val.length > 0) parts.push(val.join(","));
  }

  if (parts.length === 0) return undefined;
  const rawValue = parts.join(",");
  const kv = parseCmcdPairs(rawValue);
  const sid = str(kv.sid);
  const cid = str(kv.cid);
  const ot = str(kv.ot);
  const sf = str(kv.sf);
  const st = str(kv.st);
  const br = num(kv.br);
  const tb = num(kv.tb);
  const mtp = num(kv.mtp);
  const rtp = num(kv.rtp);
  const bl = num(kv.bl);
  const dl = num(kv.dl);
  const d = num(kv.d);
  const pr = num(kv.pr);
  const v = num(kv.v);

  return {
    version: v ?? 1,
    valid: true,
    ...(sid ? { sid, session_id: sid } : {}),
    ...(cid ? { cid } : {}),
    ...(ot ? { ot } : {}),
    ...(sf ? { sf } : {}),
    ...(st ? { st } : {}),
    ...(br !== undefined ? { br_kbps: br } : {}),
    ...(tb !== undefined ? { tb_kbps: tb } : {}),
    ...(mtp !== undefined ? { mtp_kbps: mtp } : {}),
    ...(rtp !== undefined ? { rtp_kbps: rtp } : {}),
    ...(bl !== undefined ? { bl_ms: bl } : {}),
    ...(dl !== undefined ? { dl_ms: dl } : {}),
    ...(d !== undefined ? { object_duration_ms: d } : {}),
    ...(pr !== undefined ? { playback_rate: pr } : {}),
    ...(kv.su === true || kv.su === "true" ? { startup: true } : {}),
    ...(kv.bs === true || kv.bs === "true" ? { buffer_starvation: true } : {}),
    raw_value: rawValue,
    canonical_value: rawValue,
  };
}
