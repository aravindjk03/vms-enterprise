/** The site chosen in the header, so new records default to where the person is working. App keeps it current. */
let preferredSite = '';

export const setPreferredSite = (siteId: string) => {
  preferredSite = siteId;
};

/** The header's site when the person may use it, else their own default site, else the first one. */
export const defaultSiteId = (sites: Array<{ siteId: string }>, fallback?: string | null): string =>
  sites.find(s => s.siteId === preferredSite)?.siteId ?? sites.find(s => s.siteId === fallback)?.siteId ?? sites[0]?.siteId ?? '';
