'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { User } from '@/lib/auth';
import { requestJson, tts } from '@/lib/api-client';
import AlarmNotifications from './alarm-notifications';
import BuildingAssistant from './building-assistant';
import { Icon } from './icons';
import { ADMIN_NAVIGATION, NAV_SECTIONS, findNavItem } from './navigation';
import { SITE_STORAGE_KEY, SiteContext, type SiteSummary } from './site-context';

export type WorkspaceProps = {
  user: User;
  title?: string;
  /** 'frame' fills the area under the top bar with edge-to-edge panes (no page padding). */
  variant?: 'dashboard' | 'workspace' | 'frame';
  contentClassName?: string;
  /** The site this page is about, when its URL fixes one; drives the sidebar site selector. */
  siteId?: string | null;
  children: React.ReactNode;
};

export default function Workspace({
  user,
  title = 'Overview',
  variant = 'workspace',
  contentClassName,
  siteId: pageSiteId = null,
  children,
}: WorkspaceProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const pathname = usePathname() ?? '/admin';
  const activeItem = findNavItem(pathname);
  const [sites, setSites] = useState<SiteSummary[]>([]);
  const [sitesLoaded, setSitesLoaded] = useState(false);
  const [storedSiteId, setStoredSiteId] = useState<string | null>(null);

  const reloadSites = useCallback(async () => {
    try {
      // Sites are the TTS applications the user can see.
      const data = await requestJson<{ applications?: Array<{ ids: { application_id: string }; name?: string }> }>(`${tts('applications')}?field_mask=name&limit=1000&order=name`);
      setSites((data.applications ?? []).map(app => ({ id: app.ids.application_id, name: app.name || app.ids.application_id })));
    } catch {
      // The selector shows "No sites yet"; pages report their own errors.
    } finally {
      setSitesLoaded(true);
    }
  }, []);
  useEffect(() => {
    setStoredSiteId(window.localStorage.getItem(SITE_STORAGE_KEY) || null);
    void reloadSites();
  }, [reloadSites]);

  // The page's own site wins; otherwise the last one chosen; otherwise the first.
  const siteId = pageSiteId ?? (sites.some(site => site.id === storedSiteId) ? storedSiteId : (sites[0]?.id ?? null));
  useEffect(() => {
    if (siteId) window.localStorage.setItem(SITE_STORAGE_KEY, String(siteId));
  }, [siteId]);
  const siteIds = useMemo(() => sites.map(site => site.id), [sites]);
  const siteContext = useMemo(() => ({ user, sites, siteId, loaded: sitesLoaded, reloadSites }), [user, sites, siteId, sitesLoaded, reloadSites]);

  function chooseSite(value: string) {
    if (value === 'new') {
      router.push('/premises?new_site=1');
      return;
    }
    const id = value;
    window.localStorage.setItem(SITE_STORAGE_KEY, String(id));
    setStoredSiteId(id);
    // Pages showing one site follow the selector; pages about a building or asset go back to its premises.
    if (activeItem?.siteScoped && pathname === activeItem.href) router.push(`${pathname}?site=${encodeURIComponent(id)}`);
    else if (pageSiteId) router.push(`/premises?site=${encodeURIComponent(id)}`);
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(prev => !prev);
      } else if (event.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  useEffect(() => {
    if (searchOpen) {
      searchInput.current?.focus();
    } else {
      setSearchQuery('');
    }
  }, [searchOpen]);

  const filteredTools = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return ADMIN_NAVIGATION;
    return ADMIN_NAVIGATION.filter(item =>
      `${item.label} ${item.section} ${item.keywords ?? ''} ${item.href}`.toLowerCase().includes(q),
    );
  }, [searchQuery]);

  const outerClass = variant === 'dashboard' ? 'dashboard' : 'workspace';
  const innerClass = contentClassName ?? (variant === 'dashboard' ? 'content' : variant === 'frame' ? 'frame-content' : 'workspace-content');

  return (
    <SiteContext.Provider value={siteContext}>
    <div className={outerClass}>
      <a className="skip-link" href="#mainContent">
        Skip to main content
      </a>
      <div className="app-shell">
        <aside
          className="sidebar"
          id="workspaceSidebar"
          aria-label="Primary navigation"
        >
          <div className="brand">
            <div className="brand-mark">
              <Icon name="building" />
            </div>
            <div>
              <strong>Smart Building</strong>
              <span>Operations console</span>
            </div>
          </div>
          <div className="site-switcher">
            <label htmlFor="siteSelector">Site</label>
            <div className="site-select">
              <Icon name="site" />
              <select id="siteSelector" value={siteId ?? ''} onChange={event => chooseSite(event.target.value)} disabled={!sitesLoaded}>
                {!sites.length && <option value="">{sitesLoaded ? 'No sites yet' : 'Loading…'}</option>}
                {sites.map(site => (
                  <option key={site.id} value={site.id}>
                    {site.name}
                  </option>
                ))}
                <option value="new">+ New site…</option>
              </select>
            </div>
          </div>
          <nav className="side-nav" aria-label="Main">
            {NAV_SECTIONS.map(({ title: section }) => (
                <div key={section}>
                  <span className="nav-label">{section}</span>
                  {ADMIN_NAVIGATION.filter(item => item.section === section).map(item => {
                    const isActive = item === activeItem;
                    return (
                      <Link
                        key={item.href}
                        className={`nav-item${isActive ? ' active' : ''}`}
                        href={item.href}
                        aria-current={isActive ? 'page' : undefined}
                      >
                        <Icon name={item.icon} />
                        {item.label}
                      </Link>
                    );
                  })}
                </div>
              ))}
          </nav>
          <div className="sidebar-footer">
            <div className="admin-avatar" aria-hidden="true">
              {initials(user.name)}
            </div>
            <div className="admin-meta">
              <strong>{user.name}</strong>
              <span>{user.is_admin ? 'Administrator' : 'User'}</span>
            </div>
            <a className="icon-button" href="/oauth/logout" aria-label="Log out" title="Log out">
              <Icon name="logout" />
            </a>
          </div>
        </aside>

        <main className="main-panel" id="mainContent" tabIndex={-1}>
          <header className="topbar">
            <div className="topbar-left">
              <nav className="breadcrumb" aria-label="Breadcrumb">
                {activeItem?.section !== activeItem?.label && (
                  <>
                    <span>{activeItem?.section ?? 'Workspace'}</span>
                    <b aria-hidden="true">/</b>
                  </>
                )}
                {activeItem && activeItem.label !== title && (
                  <>
                    <Link href={activeItem.href}>{activeItem.label}</Link>
                    <b aria-hidden="true">/</b>
                  </>
                )}
                <strong aria-current="page">{title}</strong>
              </nav>
            </div>
            {(
              <div className="topbar-actions">
                <button
                  className="search-button"
                  type="button"
                  aria-label="Search workspace"
                  aria-haspopup="dialog"
                  onClick={() => setSearchOpen(true)}
                >
                  <Icon name="search" />
                  <span>Go to page…</span>
                  <kbd>Ctrl K</kbd>
                </button>
              </div>
            )}
          </header>
          <div className={innerClass}>{children}</div>
        </main>
      </div>

      {searchOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Search workspace tools"
          onClick={event => {
            if (event.target === event.currentTarget) setSearchOpen(false);
          }}
        >
          <div className="modal-card">
            <div className="panel-heading">
              <h2>Go to page</h2>
              <button className="icon-button" type="button" aria-label="Close search" onClick={() => setSearchOpen(false)}>
                <Icon name="close" />
              </button>
            </div>
            <input
              ref={searchInput}
              type="search"
              placeholder="Search pages, e.g. firmware or BLE"
              aria-label="Search pages"
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && filteredTools[0]) {
                  setSearchOpen(false);
                  router.push(filteredTools[0].href);
                }
              }}
              style={{ width: '100%', marginBottom: 12 }}
            />
            <div className="palette-list">
              {filteredTools.map(item => (
                <Link key={item.href} href={item.href} className="palette-item" onClick={() => setSearchOpen(false)}>
                  <span>
                    <Icon name={item.icon} />
                    {item.label}
                  </span>
                  <small>{item.section}</small>
                </Link>
              ))}
              {!filteredTools.length && <p className="muted">No matching pages.</p>}
            </div>
          </div>
        </div>
      )}

      <AlarmNotifications siteIds={siteIds} />
      <BuildingAssistant />
    </div>
    </SiteContext.Provider>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : (parts[0]?.[1] ?? ''))).toUpperCase() || '?';
}
