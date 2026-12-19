// The send page (/to#…): the person with the link picks files and sends them.
//
// Until the app is wired in, every action only says so in the console. The integration replaces the
// `actions` below with the real ones and calls `ui.update(view)` whenever the state changes.
import './styles/app.css';
import { mountFooter, mountSend, type SendActions } from './ui';

mountFooter();

const notWired = (name: string) => () => {
	console.info(`JustSend: ${name} isn't wired to the app yet.`);
};

// Mutable on purpose: the development mock swaps in its own handlers.
const actions: SendActions = {
	addFiles: notWired('addFiles'),
	removeFile: notWired('removeFile'),
	send: notWired('send'),
	stop: notWired('stop'),
	sendMore: notWired('sendMore'),
	retry: notWired('retry')
};

const ui = mountSend(actions);

if (import.meta.env.DEV && new URLSearchParams(location.search).has('mock')) {
	// Development only: Vite drops this branch, and the mock with it, from production builds.
	void import('./ui/mock').then(({ mockSend }) => mockSend(ui, actions));
} else {
	ui.update({ screen: 'pick', files: [], totalBytes: 0, limitReached: false });
}
