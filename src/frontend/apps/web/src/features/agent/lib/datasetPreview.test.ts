/**
 * Đọc phản hồi GET /api/v1/datasets/{id}/data (lib/datasetPreview.ts) dù có bọc BaseResponse hay không.
 *
 * Chạy (từ src/frontend):
 *   npx tsc --module commonjs --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck \
 *     --lib es2020,dom --types node --outDir node_modules/.cache/review-test --rootDir apps/web/src \
 *     apps/web/src/features/agent/lib/datasetPreview.test.ts
 *   node --test "$PWD/node_modules/.cache/review-test/features/agent/lib/datasetPreview.test.js"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readDatasetPreview } from "./datasetPreview";

const rows = [{ RI: 1.52, Na: 13.6, Type: 1 }, { RI: 1.51, Na: 13.9, Type: 2 }];

test("backend v1 hiện tại: BaseResponse bọc { rows, records }", () => {
  const response = { success: true, message: "Data retrieved successfully", data: { rows: 214, records: rows } };
  assert.deepEqual(readDatasetPreview(response), { rows: 214, records: rows });
});

test("dạng đã bóc vỏ { rows, data } (datasetApi cũ có transformResponse)", () => {
  assert.deepEqual(readDatasetPreview({ rows: 2, data: rows }), { rows: 2, records: rows });
  assert.deepEqual(readDatasetPreview({ rows: 2, records: rows }), { rows: 2, records: rows });
  assert.deepEqual(readDatasetPreview({ data: { rows: 2, data: rows } }), { rows: 2, records: rows });
});

test("phản hồi lạ không làm vỡ trang: không có dòng nào", () => {
  for (const bad of [undefined, null, "x", 5, {}, { data: "x" }, { data: { records: "x" } }, { data: { rows: "nhiều" } }]) {
    const result = readDatasetPreview(bad);
    assert.deepEqual(result.records, []);
    assert.equal(result.rows, undefined);
  }
});

test("bỏ dòng không phải object", () => {
  const response = { data: { rows: 3, records: [rows[0], null, 7, "x", [1, 2], rows[1]] } };
  assert.deepEqual(readDatasetPreview(response).records, rows);
});
