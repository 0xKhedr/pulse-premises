'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { User } from '@/lib/auth';
import { requestJson, tts } from '@/lib/api-client';
import AlarmNotifications from './alarm-notifications';
import BuildingAssistant from './building-assistant';
import { Icon, type IconName } from './icons';
import { ADMIN_NAVIGATION, NAV_SECTIONS, findNavItem } from './navigation';
import { SITE_STORAGE_KEY, SiteContext, type SiteSummary } from './site-context';
import { useCarbonTheme } from './theme-context';
import { CommandTrackingProvider } from '@/components/ui/command-tracking';

export type WorkspaceProps = {
  user: User;
  title?: string;
  /** 'frame' fills the area under the 48px Carbon header with edge-to-edge 1g panes. */
  variant?: 'dashboard' | 'workspace' | 'frame';
  contentClassName?: string;
  /** The site this page is about, when its URL fixes one; drives the header site selector. */
  siteId?: string | null;
  children: React.ReactNode;
};

/** Primary destinations in the 48px Carbon left icon rail (matching 1g). */
const RAIL_ITEMS: Array<{ href: string; label: string; icon: IconName; match?: string[] }> = [
  { href: '/admin', label: 'Overview', icon: 'overview' },
  { href: '/premises', label: 'Monitor', icon: 'map', match: ['/sites/'] },
  { href: '/operations', label: 'Operations', icon: 'time' },
  { href: '/device-capabilities-manager', label: 'Devices', icon: 'device' },
  { href: '/gateway-monitor', label: 'Gateways', icon: 'gateway' },
  { href: '/admin/ble-bridges', label: 'Intermediate gateways', icon: 'bluetooth' },
];

export default function Workspace({
  user,
  title = 'Overview',
  variant = 'workspace',
  contentClassName,
  siteId: pageSiteId = null,
  children,
}: WorkspaceProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const pathname = usePathname() ?? '/admin';
  const activeItem = findNavItem(pathname);
  const { theme, setTheme, toggleTheme } = useCarbonTheme();

  const [sites, setSites] = useState<SiteSummary[]>([]);
  const [sitesLoaded, setSitesLoaded] = useState(false);
  const [storedSiteId, setStoredSiteId] = useState<string | null>(null);

  const reloadSites = useCallback(async () => {
    try {
      const data = await requestJson<{ applications?: Array<{ ids: { application_id: string }; name?: string }> }>(
        `${tts('applications')}?field_mask=name&limit=1000&order=name`,
      );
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

  const siteId = pageSiteId ?? (sites.some(site => site.id === storedSiteId) ? storedSiteId : (sites[0]?.id ?? null));
  useEffect(() => {
    if (siteId) window.localStorage.setItem(SITE_STORAGE_KEY, String(siteId));
  }, [siteId]);

  const siteIds = useMemo(() => sites.map(site => site.id), [sites]);
  const siteContext = useMemo(
    () => ({ user, sites, siteId, loaded: sitesLoaded, reloadSites }),
    [user, sites, siteId, sitesLoaded, reloadSites],
  );

  function chooseSite(value: string) {
    if (value === 'new') {
      router.push('/premises?new_site=1');
      return;
    }
    const id = value;
    window.localStorage.setItem(SITE_STORAGE_KEY, String(id));
    setStoredSiteId(id);
    if (activeItem?.siteScoped && pathname === activeItem.href) {
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.set('site', id);
      router.push(`${pathname}?${nextParams.toString()}`);
    } else if (pageSiteId) {
      router.push(`/premises?site=${encodeURIComponent(id)}`);
    }
  }

  useEffect(() => {
    setDrawerOpen(false);
    setUserMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(prev => !prev);
      } else if ((event.ctrlKey || event.metaKey) && event.key === '/') {
        event.preventDefault();
        setAssistantOpen(prev => !prev);
      } else if (event.key === 'Escape') {
        if (searchOpen) setSearchOpen(false);
        else if (drawerOpen) setDrawerOpen(false);
        else if (userMenuOpen) setUserMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen, drawerOpen, userMenuOpen]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [userMenuOpen]);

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

  const isPreviewUser = user.id === 'preview' || user.name.toLowerCase().includes('preview');
  const outerClass = variant === 'dashboard' ? 'dashboard' : 'workspace';
  const innerClass =
    contentClassName ?? (variant === 'dashboard' ? 'content' : variant === 'frame' ? 'frame-content' : 'workspace-content');

  const isRailActive = (item: (typeof RAIL_ITEMS)[number]) => {
    if (pathname === item.href) return true;
    if (item.href !== '/admin' && pathname.startsWith(`${item.href}/`)) return true;
    return (item.match ?? []).some(prefix => pathname.startsWith(prefix));
  };

  return (
    <SiteContext.Provider value={siteContext}>
      <CommandTrackingProvider>
      <div className={outerClass}>
        <a className="skip-link" href="#mainContent">
          Skip to main content
        </a>

        <div className="app-shell">
          {/* Carbon 48px Global Shell Header (1g) */}
          <header className="carbon-header" aria-label="Pulse Premises">
            <button
              type="button"
              className="carbon-header-action"
              aria-label={drawerOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={drawerOpen}
              aria-controls="carbonNavDrawer"
              onClick={() => setDrawerOpen(prev => !prev)}
            >
              <Icon name={drawerOpen ? 'close' : 'menu'} size={20} />
            </button>

            <Link href="/admin" className="carbon-header-brand">
              <b>Pulse</b> Premises
            </Link>

            <div className="site-switcher carbon-site-switcher">
              <label htmlFor="siteSelector">Site</label>
              <div className="site-select">
                <select
                  id="siteSelector"
                  className="carbon-raw-select"
                  value={siteId ?? ''}
                  onChange={event => chooseSite(event.target.value)}
                  disabled={!sitesLoaded}
                  aria-label="Active site"
                >
                  {!sites.length && <option value="">{sitesLoaded ? 'No sites yet' : 'Loading…'}</option>}
                  {sites.map(site => (
                    <option key={site.id} value={site.id}>
                      {site.name}
                    </option>
                  ))}
                  <option value="new">+ New site…</option>
                </select>
                <Icon name="chevronDown" size={16} className="site-select-chevron" />
              </div>
            </div>

            <span className="carbon-header-spacer" />

            {isPreviewUser && (
              <span className="carbon-header-demo preview-banner" role="status">
                <Icon name="info" size={16} />
                Demo data
              </span>
            )}

            <button
              type="button"
              className="carbon-header-action"
              aria-label="Search workspace (Ctrl+K)"
              title="Search pages (Ctrl+K)"
              aria-haspopup="dialog"
              onClick={() => setSearchOpen(true)}
            >
              <Icon name="search" size={20} />
            </button>

            <button
              type="button"
              className="carbon-header-action"
              aria-label={theme === 'white' ? 'Switch to Gray 100 dark theme' : 'Switch to White light theme'}
              title={theme === 'white' ? 'Theme: White (click for Gray 100)' : 'Theme: Gray 100 (click for White)'}
              onClick={toggleTheme}
            >
              <Icon name={theme === 'white' ? 'dark' : 'light'} size={20} />
            </button>

            <button
              type="button"
              className="carbon-header-action"
              aria-label="Toggle Building Assistant (Ctrl+/)"
              title="Help & Assistant (Ctrl+/)"
              aria-expanded={assistantOpen}
              onClick={() => setAssistantOpen(prev => !prev)}
            >
              <Icon name="help" size={20} />
            </button>

            <div className="carbon-header-user-wrap" ref={userMenuRef}>
              <button
                type="button"
                className="carbon-header-action"
                aria-label={`Account menu (${user.name})`}
                aria-expanded={userMenuOpen}
                aria-haspopup="menu"
                onClick={() => setUserMenuOpen(prev => !prev)}
              >
                <Icon name="user" size={20} />
              </button>
              {userMenuOpen && (
                <div className="carbon-user-menu" role="menu">
                  <div className="carbon-user-meta">
                    <strong>{user.name}</strong>
                    <span>{user.is_admin ? 'Administrator' : 'Operator'}</span>
                  </div>
                  <button
                    type="button"
                    className="carbon-user-menu-item"
                    role="menuitem"
                    onClick={() => setTheme(theme === 'white' ? 'g100' : 'white')}
                  >
                    <span>Theme: {theme === 'white' ? 'White' : 'Gray 100'}</span>
                    <Icon name={theme === 'white' ? 'dark' : 'light'} size={16} />
                  </button>
                  <a className="carbon-user-menu-item" role="menuitem" href="/oauth/logout">
                    <span>Log out</span>
                    <Icon name="logout" size={16} />
                  </a>
                </div>
              )}
            </div>
          </header>

          {/* Carbon 48px Left Icon Rail (1g) */}
          <aside className="carbon-rail" id="workspaceSidebar" aria-label="Primary navigation">
            {RAIL_ITEMS.map(item => {
              const active = isRailActive(item);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`carbon-rail-item${active ? ' active' : ''}`}
                  aria-label={item.label}
                  title={item.label}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon name={item.icon} size={20} />
                </Link>
              );
            })}
            <span className="carbon-rail-spacer" />
            <Link
              href="/admin/alarms"
              className={`carbon-rail-item${pathname === '/admin/alarms' ? ' active' : ''}`}
              aria-label="Alerts"
              title="Alerts"
              aria-current={pathname === '/admin/alarms' ? 'page' : undefined}
            >
              <Icon name="bell" size={20} />
            </Link>
            <Link
              href="/admin/audit-log"
              className={`carbon-rail-item${pathname === '/admin/audit-log' ? ' active' : ''}`}
              aria-label="Audit log"
              title="Audit log"
              aria-current={pathname === '/admin/audit-log' ? 'page' : undefined}
            >
              <Icon name="log" size={20} />
            </Link>
          </aside>

          {/* Expandable Carbon SideNav Drawer */}
          {drawerOpen && (
            <>
              <div className="carbon-drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
              <nav id="carbonNavDrawer" className="carbon-drawer" aria-label="All pages">
                {NAV_SECTIONS.map(({ title: section }) => (
                  <div key={section}>
                    <div className="carbon-drawer-section">{section}</div>
                    {ADMIN_NAVIGATION.filter(item => item.section === section).map(item => {
                      const isActive = item === activeItem;
                      return (
                        <Link
                          key={item.href}
                          href={item.href}
                          className={`carbon-drawer-item${isActive ? ' active' : ''}`}
                          aria-current={isActive ? 'page' : undefined}
                          onClick={() => setDrawerOpen(false)}
                        >
                          <Icon name={item.icon} size={16} />
                          <span>{item.label}</span>
                        </Link>
                      );
                    })}
                  </div>
                ))}
              </nav>
            </>
          )}

          <main className="main-panel" id="mainContent" tabIndex={-1}>
            {variant !== 'frame' && (
              <div className="page-breadcrumb-bar">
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
            )}
            <div className={innerClass}>{children}</div>
          </main>
        </div>

        {/* Carbon Ctrl+K Search Palette */}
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
                  <Icon name="close" size={20} />
                </button>
              </div>
              <input
                ref={searchInput}
                type="search"
                placeholder="Search pages, e.g. premises, devices, profiles or BLE"
                aria-label="Search pages"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && filteredTools[0]) {
                    setSearchOpen(false);
                    router.push(filteredTools[0].href);
                  }
                }}
                style={{ width: '100%', marginBottom: 12, background: 'var(--layer2)' }}
              />
              <div className="palette-list">
                {filteredTools.map(item => (
                  <Link key={item.href} href={item.href} className="palette-item" onClick={() => setSearchOpen(false)}>
                    <span>
                      <Icon name={item.icon} size={16} />
                      {item.label}
                    </span>
                    <small>{item.section}</small>
                  </Link>
                ))}
                {!filteredTools.length && (
                  <p className="muted" style={{ padding: '12px 0', margin: 0 }}>
                    No matching pages.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        <AlarmNotifications siteIds={siteIds} />
        <BuildingAssistant open={assistantOpen} onOpenChange={setAssistantOpen} />
      </div>
      </CommandTrackingProvider>
    </SiteContext.Provider>
  );
}
