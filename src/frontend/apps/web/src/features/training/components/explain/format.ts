/** Number formatting shared by the "Giải thích mô hình" components. */

export const formatPercent = (value: number) => `${(value * 100).toFixed(1)}%`;

export const formatNumber = (value: number) =>
  Math.abs(value) >= 100 ? value.toFixed(1) : Math.abs(value) >= 1 ? value.toFixed(3) : value.toFixed(4);

/** A column value as shown to the user (numbers trimmed, empty as a dash). */
export const formatValue = (value: unknown) => {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(4)));
  return String(value);
};
