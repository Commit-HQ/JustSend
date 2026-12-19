// The send page (/to#…): the person with the link picks files and sends them.
import './styles/app.css';
import { startSend } from './app/send';
import { mountFooter, mountSend, type SendActions } from './ui';

mountFooter();

const idle = () => undefined;

// Mutable on purpose: the app, or the development mock, fills in the real handlers.
const actions: SendActions = {
	addFiles: idle,
	removeFile: idle,
	send: idle,
	stop: idle,
	sendMore: idle,
	retry: idle
};

const ui = mountSend(actions);

if (import.meta.env.DEV && new URLSearchParams(location.search).has('mock')) {
	// Development only: Vite drops this branch, and the mock with it, from production builds.
	void import('./ui/mock').then(({ mockSend }) => mockSend(ui, actions));
} else {
	startSend(ui, actions);
}
