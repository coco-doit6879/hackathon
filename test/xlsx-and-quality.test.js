import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readXlsxFile from "read-excel-file/node";
import { buildXlsx } from "../src/xlsx.js";
import { inspectDataQuality, formatDataQualityMarkdown } from "../src/data-quality.js";
import { loadTrack } from "../src/config.js";

test("buildXlsx generates valid multi-sheet workbook readable by read-excel-file", async () => {
  const buf = buildXlsx([
    {
      name: "KetQua",
      headers: ["message_id", "content", "confidence", "is_spam"],
      rows: [
        ["MSG01", "Phim hay quá & âm thanh đỉnh", 0.95, false],
        ["MSG02", "Nhận quà liền tay", 0.99, true],
      ],
    },
    {
      name: "TheoAction",
      headers: ["Action", "SoLuong"],
      rows: [["AUTO_REPLY", 1], ["IGNORE", 1]],
    },
  ]);

  const sheets = await readXlsxFile(buf);
  assert.deepEqual(sheets.map((s) => s.sheet), ["KetQua", "TheoAction"]);

  const s1 = sheets[0].data;
  assert.deepEqual(s1[0], ["message_id", "content", "confidence", "is_spam"]);
  assert.equal(s1[1][0], "MSG01");
  assert.equal(s1[1][1], "Phim hay quá & âm thanh đỉnh");
  assert.equal(s1[1][2], 0.95);
  assert.equal(s1[1][3], false);

  const s2 = sheets[1].data;
  assert.deepEqual(s2[1], ["AUTO_REPLY", 1]);
});

test("inspectDataQuality catches missing, duplicate, invalid format, mismatch, and expired schedules", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dq-test-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "Social_Posts.csv"),
      "post_id,platform,film_id\nP1,facebook,FILM001\nP1,facebook,FILM001\n"
    );
    fs.writeFileSync(
      path.join(tmp, "Social_Profiles.csv"),
      "social_user_id,platform\nU1,facebook\n"
    );
    fs.writeFileSync(
      path.join(tmp, "Social_Messages.csv"),
      [
        "message_id,post_id,platform,social_user_id,film_id,content,created_at,likes_count",
        "M1,P1,facebook,U1,FILM001,Chào cả nhà nhé,2026-10-01 10:00:00,5",
        "M2,P1,facebook,U1,FILM001,Chào cả nhà nhé,2026-10-01 10:05:00,2",
        "M3,P_MISS,instagram,U_MISS,FILM002,,not-a-date,-3",
        "M3,P1,facebook,U1,FILM999,Lỗi tập 3,2026-10-01 10:10:00,1",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "Social_Labels_Train.csv"),
      "message_id,topic,sentiment,priority\nM1,bad_topic,weird_sent,low\nM_ORPHAN,off_topic,neutral,low\n"
    );

    const track = loadTrack("social");
    const report = await inspectDataQuality({ dataDir: tmp, refDir: "datasets/btc", track });
    assert.ok(report.categories.missing.count >= 4, "detects missing fields and orphans");
    assert.ok(report.categories.duplicates.count >= 3, "detects duplicate IDs and duplicate text");
    assert.ok(report.categories.invalid_format.count >= 5, "detects bad date, platform, likes, and label values");
    assert.ok(report.categories.film_episode_mismatch.count >= 1, "detects message vs post film_id mismatch");
    if (report.reference_loaded) {
      assert.ok(report.categories.expired_schedules.count >= 1, "detects expired schedules in reference workbook");
    }
    const md = formatDataQualityMarkdown(report);
    assert.match(md, /Báo cáo kiểm tra chất lượng dữ liệu/);
    assert.match(md, /Thiếu dữ liệu/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
