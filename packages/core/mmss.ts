const CLOCK = /^(?:(\d+):([0-5]\d)|(\d{1,3})):([0-5]\d)(?:\.(\d{1,3}))?$/u;

export function mmssSeconds(clock: string): number | null {
  const match = CLOCK.exec(clock.trim());
  if (match === null) return null;
  const [, hours, hourMinutes, minutes, seconds, fraction] = match;
  const whole = hours === undefined ? Number(minutes) * 60 : Number(hours) * 3_600 + Number(hourMinutes) * 60;
  return ((whole + Number(seconds)) * 1_000 + Number((fraction ?? "").padEnd(3, "0"))) / 1_000;
}

export function mmss(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1_000));
  const two = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const fraction = ms % 1_000 === 0 ? "" : `.${String(ms % 1_000).padStart(3, "0").replace(/0+$/u, "")}`;
  const rest = `${two(Math.floor(ms / 1_000) % 60)}${fraction}`;
  return hours === 0 ? `${two(minutes)}:${rest}` : `${hours}:${two(minutes)}:${rest}`;
}
