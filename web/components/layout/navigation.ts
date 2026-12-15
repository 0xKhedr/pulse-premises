import type { IconName } from './icons';

export type NavSection = 'Operate' | 'Premises' | 'Network' | 'Device library' | 'Administration';

export type NavItem = {
  href: string;
  label: string;
  section: NavSection;
  icon: IconName;
  /** Other path prefixes that belong to this item (editors, detail pages). */
  match?: string[];
  /** Extra words for the Ctrl K palette. */
  keywords?: string;
  /** The page shows the selected site, so switching site reloads it for that site. */
  siteScoped?: boolean;
};

export const NAV_SECTIONS: Array<{ title: NavSection; description: string }> = [
  { title: 'Operate', description: 'Live status, monitoring and alarms' },
  { title: 'Premises', description: 'Sites, buildings, floors, zones and assets' },
  { title: 'Network', description: 'Devices, gateways and BLE bridges' },
  { title: 'Device library', description: 'Profiles, sensors and firmware' },
  { title: 'Administration', description: 'Rules, provisioning and audit trail' },
];

/** The one list of admin pages: sidebar, breadcrumbs, Ctrl K palette and dashboard tools all read it. */
export const ADMIN_NAVIGATION: NavItem[] = [
  { href: '/admin', label: 'Overview', section: 'Operate', icon: 'overview', keywords: 'dashboard home' },
  { href: '/dashboards', label: 'Statistics', section: 'Operate', icon: 'sliders', keywords: 'dashboards analytics energy environment occupancy safety comfort reports', siteScoped: true },
  { href: '/monitor', label: 'Monitor', section: 'Operate', icon: 'monitor', keywords: 'live floor map', siteScoped: true },
  { href: '/admin/alarms', label: 'Alarms', section: 'Operate', icon: 'bell' },

  { href: '/premises', label: 'Premises', section: 'Premises', icon: 'map', match: ['/sites/'], keywords: 'site map buildings floors floor plans zones assets placement gateways', siteScoped: true },

  { href: '/device-capabilities-manager', label: 'Devices', section: 'Network', icon: 'device', keywords: 'enrollment downlink capabilities nodes' },
  { href: '/gateway-monitor', label: 'Gateways', section: 'Network', icon: 'gateway', keywords: 'lorawan' },
  { href: '/admin/ble-bridges', label: 'Intermediate gateways', section: 'Network', icon: 'bluetooth', keywords: 'ble bridges sensors' },

  { href: '/sensor-profile-manager', label: 'Sensor profiles', section: 'Device library', icon: 'sliders', match: ['/sensor-profile-editor'], keywords: 'decoder formatter telemetry' },
  { href: '/sensor-catalog-manager', label: 'Sensor catalog', section: 'Device library', icon: 'catalog', keywords: 'hardware models' },
  { href: '/firmware-module-manager', label: 'Firmware modules', section: 'Device library', icon: 'code', keywords: 'drivers libraries' },

  { href: '/alarm-settings-page', label: 'Alarm settings', section: 'Administration', icon: 'bell', keywords: 'thresholds rules notifications' },
  { href: '/admin/provision-options', label: 'Provisioning', section: 'Administration', icon: 'settings', keywords: 'provision options' },
  { href: '/admin/audit-log', label: 'Audit log', section: 'Administration', icon: 'log' },
];

/** Finds the navigation item a path belongs to (longest prefix wins). */
export function findNavItem(pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  let bestLength = -1;
  for (const item of ADMIN_NAVIGATION) {
    for (const prefix of [item.href, ...(item.match ?? [])]) {
      const hit = pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
      if (hit && prefix.length > bestLength) {
        best = item;
        bestLength = prefix.length;
      }
    }
  }
  return best;
}
