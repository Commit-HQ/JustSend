// The plain pages: how it works, privacy and not found. The styles, the footer, and the icons and
// illustrations in their HTML.
import './styles/app.css';
import { purgeLeftovers } from './files/purge';
import { hydratePage, mountFooter } from './ui';

hydratePage();
mountFooter();
// Received files that a closed receive tab left in this browser's storage go as soon as any JustSend page
// opens, not only the start page. A live receive tab holds a lock on its own files, so they stay.
void purgeLeftovers();
