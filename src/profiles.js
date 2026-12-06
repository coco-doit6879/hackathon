// Lookup Social_Profiles from Users (Bang1) Excel dataset when available.
import fs from "node:fs";
import readXlsxFile from "read-excel-file/node";

const DEFAULT_USERS_FILE = "d:\\CSG\\CCP SU26\\Bản sao của Social_Responder_01_Users.xlsm";
const byId = new Map();
let loaded = false;

export async function loadProfiles(filePath = process.env.USERS_XLSX_PATH || DEFAULT_USERS_FILE) {
  if (loaded) return byId.size;
  loaded = true;
  if (!fs.existsSync(filePath)) return 0;
  try {
    const sheets = await readXlsxFile(filePath);
    const sp = Array.isArray(sheets) ? sheets.find((s) => s.sheet === "Social_Profiles") : null;
    if (!sp || !sp.data || sp.data.length < 2) return 0;
    const headers = sp.data[0];
    const idx = Object.fromEntries(headers.map((h, k) => [h, k]));
    for (let r = 1; r < sp.data.length; r++) {
      const row = sp.data[r];
      const id = row[idx.social_user_id];
      if (!id) continue;
      byId.set(String(id), {
        social_user_id: String(id),
        platform: row[idx.platform] || null,
        display_alias: row[idx.display_alias] || null,
        is_brand_account: Boolean(row[idx.is_brand_account]),
        moderation_note: row[idx.moderation_note] || null,
      });
    }
    console.log(`[profiles] Loaded ${byId.size} Social_Profiles from ${filePath}`);
  } catch (err) {
    console.error("[profiles] Failed to load Social_Profiles:", err.message);
  }
  return byId.size;
}

export function lookupProfile(socialUserId) {
  if (!socialUserId) return null;
  return byId.get(String(socialUserId)) || null;
}
