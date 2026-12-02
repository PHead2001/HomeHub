import { SetupScreen } from '@/components/devices/setup-screen';
import { sectionMetadata } from '@/lib/shell/page-titles';

// SL-13: the page title.
export const metadata = sectionMetadata('setup');

// "Set up a wall tablet" (docs/modules/devices/README.md). Always available; the server's
// HOMEHUB_DEVICES_ENABLED kill switch decides whether redemption and device actions work.
export default function SetupPage() {
  return <SetupScreen />;
}
