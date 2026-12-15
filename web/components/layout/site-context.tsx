'use client';

import { createContext, useContext } from 'react';
import type { User } from '@/lib/auth';

/** A site is a TTS application. */
export type SiteSummary = { id: string; name: string };

export type SiteContextValue = {
  user: User | null;
  sites: SiteSummary[];
  /** The site chosen in the sidebar selector (null until sites load, or when there are none). */
  siteId: string | null;
  loaded: boolean;
  reloadSites: () => Promise<void>;
};

export const SiteContext = createContext<SiteContextValue>({
  user: null,
  sites: [],
  siteId: null,
  loaded: false,
  reloadSites: async () => {},
});

export const useSite = () => useContext(SiteContext);

export const SITE_STORAGE_KEY = 'pulse.site';
