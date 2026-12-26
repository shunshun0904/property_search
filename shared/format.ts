/** 万円単位の数値を「7,980万円」「1億2,800万円」の形にする */
export function formatPrice(man: number): string {
  const oku = Math.floor(man / 10000);
  const rest = Math.round(man - oku * 10000);
  if (oku === 0) return `${rest.toLocaleString("ja-JP")}万円`;
  return rest === 0 ? `${oku}億円` : `${oku}億${rest.toLocaleString("ja-JP")}万円`;
}
