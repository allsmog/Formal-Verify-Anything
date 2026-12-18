// Inputs are ordered unsigned bytes. Only the first variant wraps the sum.
export const wrapped = (a, b) => ((a + b) & 255) >>> 1;
export const widened = (a, b) => (a + b) >>> 1;
export const difference = (a, b) => a + ((b - a) >>> 1);
