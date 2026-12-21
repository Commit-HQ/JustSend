// The receive page (/): the host creates a link and files arrive in a folder on their computer.
import './styles/app.css';
import { startReceive } from './app/receive';
import { mountFooter, mountReceive, type ReceiveActions } from './ui';

mountFooter();

const idle = () => undefined;

// Mutable on purpose: the app, or the development mock, fills in the real handlers.
const actions: ReceiveActions = {
	createLink: idle,
	closeLink: idle,
	save: idle,
	saveAll: idle,
	clearStored: idle,
	newLink: idle,
	retry: idle,
	regrant: idle,
	setKeepAwake: idle
};

const ui = mountReceive(actions);

if (import.meta.env.DEV && new URLSearchParams(location.search).has('mock')) {
	// Development only: Vite drops this branch, and the mock with it, from production builds.
	void import('./ui/mock').then(({ mockReceive }) => mockReceive(ui, actions));
} else {
	startReceive(ui, actions);
}
