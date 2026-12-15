export type PortfolioSummary = {
  buildings: number;
  sites: number;
  floors: number;
  zones: number;
  assets: number;
  devices: {
    total: number;
    online: number;
    stale: number;
    offline: number;
    never_connected: number;
    active_alarms: number;
  };
  gateways: {
    total: number;
    online: number;
    offline: number;
    errors: number;
  };
};
