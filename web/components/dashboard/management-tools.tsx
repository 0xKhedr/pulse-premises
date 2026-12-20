'use client';

import { useState } from 'react';
import Link from 'next/link';
import { pulse } from '@/lib/api-client';
import { Icon } from '@/components/layout/icons';
import { ADMIN_NAVIGATION, NAV_SECTIONS } from '@/components/layout/navigation';
import { useSite } from '@/components/layout/site-context';

// Tool groups mirror the sidebar sections (minus Operate, which this dashboard already is).
const TOOL_GROUPS = NAV_SECTIONS.filter(section => section.title !== 'Operate').map(section => ({
  title: section.title,
  description: section.description,
  links: ADMIN_NAVIGATION.filter(item => item.section === section.title).map(item => [item.href, item.label, item.keywords ?? '']),
}));

const QUICK_OPERATIONS = [
  ['/premises', 'Open premises'],
  ['/device-capabilities-manager', 'Manage devices'],
  ['/dashboards', 'View statistics'],
];

export function ManagementTools() {
  const { siteId } = useSite();
  const [query, setQuery] = useState('');
  const normalized = query.trim().toLowerCase();

  const reportExports: Array<[string, string]> = [
    ...(siteId
      ? ([
          [pulse('applications', siteId, 'premises.csv'), 'Premises structure'],
          [pulse('applications', siteId, 'devices.csv'), 'Device inventory'],
          [`${pulse('applications', siteId, 'alarms')}?format=csv&limit=5000`, 'Alarm history'],
        ] as Array<[string, string]>)
      : []),
    [`${pulse('audit_events')}?format=csv&limit=5000`, 'Audit log'],
  ];

  const groups = TOOL_GROUPS.map(group => ({
    ...group,
    links: group.links.filter(([, title, keywords]) => `${group.title} ${title} ${keywords}`.toLowerCase().includes(normalized)),
  })).filter(group => group.links.length > 0);

  return (
    <>
      <section className="quick-section" aria-label="Quick operations">
        {QUICK_OPERATIONS.map(([href, title]) => (
          <Link className="operation-card" href={href} key={href}>
            <strong>{title}</strong>
            <Icon name="arrow" />
          </Link>
        ))}
      </section>

      <section className="tools-section">
        <div className="section-heading">
          <h2>Management tools</h2>
          <div className="tool-search">
            <label className="sr-only" htmlFor="toolFilter">
              Filter management tools
            </label>
            <input
              id="toolFilter"
              type="search"
              placeholder="Filter tools…"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
          </div>
        </div>
        <div className="tool-groups">
          {groups.map(group => (
            <article className="tool-group" key={group.title}>
              <div className="group-title">
                <div>
                  <h3>{group.title}</h3>
                  <p>{group.description}</p>
                </div>
              </div>
              {group.links.map(([href, title]) => (
                <Link href={href} key={href}>
                  <span>{title}</span>
                </Link>
              ))}
            </article>
          ))}
        </div>
        {!groups.length && <p role="status">No matching tools. Try a different term.</p>}
      </section>

      <section className="panel reports-panel">
        <div>
          <h2>Reports</h2>
          <p>Download CSV exports for analysis or record keeping.</p>
        </div>
        <div className="report-links">
          {reportExports.map(([href, title]) => (
            <a href={href} key={href}>
              <Icon name="download" />
              {title} <span>CSV</span>
            </a>
          ))}
        </div>
      </section>
    </>
  );
}
