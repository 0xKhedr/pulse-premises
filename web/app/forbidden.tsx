import Link from 'next/link';
import { NoPermissionState } from '@/components/ui/pulse-inventory';

export default function ForbiddenPage() {
  return (
    <main className="signin-page">
      <div style={{ width: 'min(480px, 100%)' }}>
        <NoPermissionState
          title="You can view this workspace but not perform this action"
          description="Your account does not have the required rights for this page. Ask an administrator of this site to grant access."
          rightCode="RIGHT_APPLICATION_SETTINGS_BASIC"
          action={
            <Link className="primary-button" href="/">
              Return to sign-in
            </Link>
          }
        />
      </div>
    </main>
  );
}
