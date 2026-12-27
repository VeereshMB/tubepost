export const isTimezone = (s: string) => {
  try { new Intl.DateTimeFormat('en', {timeZone: s}); return true; } catch { return false; }
};
export const isLanguage = (s: string) => /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(s);
