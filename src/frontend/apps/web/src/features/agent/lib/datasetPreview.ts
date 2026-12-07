/**
 * Đọc phản hồi GET /api/v1/datasets/{id}/data (useGetDatasetDataPreviewQuery ở core/api/datasetApi.ts).
 *
 * Backend v1 trả BaseResponse `{ message, data: { rows, records: [...] } }`. datasetApi từng có transformResponse
 * bóc vỏ thành `{ rows, data: [...] }` rồi bị bỏ - code agent đọc thẳng `.data` như một mảng nên `.slice()`
 * trên object làm vỡ cả trang. Hàm này chấp nhận cả hai dạng (và dạng lạ thì trả rỗng), để giao diện không
 * phụ thuộc chuyện datasetApi có bóc vỏ hay không.
 */

export interface DatasetPreview {
  /** Tổng số dòng của dataset (không phải số dòng trả về), nếu backend báo. */
  rows?: number;
  /** Các dòng xem trước, mỗi dòng là { cột: giá trị }. */
  records: Record<string, unknown>[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fromPayload(payload: Record<string, unknown>): DatasetPreview | null {
  const list = Array.isArray(payload.records) ? payload.records : Array.isArray(payload.data) ? payload.data : null;
  if (!list) return null;
  return {
    rows: typeof payload.rows === "number" ? payload.rows : undefined,
    records: list.filter(isObject),
  };
}

export function readDatasetPreview(response: unknown): DatasetPreview {
  if (isObject(response)) {
    // Dạng đã bóc vỏ: { rows, data | records }.
    const direct = fromPayload(response);
    if (direct) return direct;
    // Dạng BaseResponse: { data: { rows, records | data } }.
    if (isObject(response.data)) {
      const wrapped = fromPayload(response.data);
      if (wrapped) return wrapped;
    }
  }
  return { rows: undefined, records: [] };
}
