// The receive page (/): the host creates a link and files arrive in a folder on their computer.
//
// Until the app is wired in, every action only says so in the console. The integration replaces the
// `actions` below with the real ones and calls `ui.update(view)` whenever the state changes.
import './styles/app.css';
import { mountFooter, mountReceive, type ReceiveActions } from './ui';

mountFooter();

const notWired = (name: string) => () => {
	console.info(`JustSend: ${name} isn't wired to the app yet.`);
};

// Mutable on purpose: the development mock swaps in its own handlers.
const actions: ReceiveActions = {
	createLink: notWired('createLink'),
	closeLink: notWired('closeLink'),
	save: notWired('save'),
	saveAll: notWired('saveAll'),
	clearStored: notWired('clearStored'),
	newLink: notWired('newLink'),
	retry: notWired('retry')
};

const ui = mountReceive(actions);

if (import.meta.env.DEV && new URLSearchParams(location.search).has('mock')) {
	// Development only: Vite drops this branch, and the mock with it, from production builds.
	void import('./ui/mock').then(({ mockReceive }) => mockReceive(ui, actions));
} else {
	ui.update({
		screen: 'start',
		storage: 'showDirectoryPicker' in window ? 'folder' : 'browser',
		creating: false
	});
}
