let count = 0;
let previousOverflow = "";

export function lockScroll(): void {
  if (typeof document === "undefined") return;
  if (count === 0) {
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  count++;
}

export function unlockScroll(): void {
  if (typeof document === "undefined") return;
  if (count === 0) return;
  count--;
  if (count === 0) {
    document.body.style.overflow = previousOverflow;
  }
}
