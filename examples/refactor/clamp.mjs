// Pure signed-byte implementation. Its contract is checked independently.
export function clamp(x, cap = 100) {
  if (x < 0) return 0;
  if (x > cap) return cap;
  return x;
}
