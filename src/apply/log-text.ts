/** Tool or file text for a log line: one line (a C0 or C1 control, or a line or paragraph separator, is a space), not cut. */
export const logText = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
