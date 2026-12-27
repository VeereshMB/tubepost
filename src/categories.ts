/** The YouTube categories that videos can be uploaded to */
export const CATEGORIES: Record<string, string> = {
  1: 'Film & Animation', 2: 'Autos & Vehicles', 10: 'Music', 15: 'Pets & Animals', 17: 'Sports', 19: 'Travel & Events', 20: 'Gaming',
  22: 'People & Blogs', 23: 'Comedy', 24: 'Entertainment', 25: 'News & Politics', 26: 'Howto & Style', 27: 'Education',
  28: 'Science & Technology', 29: 'Nonprofits & Activism',
};
/** accepts a number or a name, in any case */
export const categoryId = (s: string): string | undefined =>
  Object.hasOwn(CATEGORIES, s) ? s : Object.keys(CATEGORIES).find((id) => CATEGORIES[id].toLowerCase() === s.toLowerCase());
