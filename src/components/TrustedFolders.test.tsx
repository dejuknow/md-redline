// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TrustedFolders, type TrustedFolder } from './TrustedFolders';

const HOME: TrustedFolder = { path: '/Users/sam', state: 'ok', home: true };
const SPECS: TrustedFolder = {
  path: '/Users/sam/specs',
  state: 'ok',
  stillOpen: { by: 'folder', path: '/Users/sam' },
};
const TEAM: TrustedFolder = { path: '/Volumes/Team/docs', state: 'ok' };

const answer = (folders: TrustedFolder[]) => new Response(JSON.stringify({ folders }));
const failure = () => new Response(JSON.stringify({ error: 'no' }), { status: 500 });

let list: () => Promise<Response>;
let remove: (path: string) => Promise<Response>;
const onRemoved = vi.fn();

beforeEach(() => {
  onRemoved.mockReset();
  list = async () => answer([HOME, SPECS, TEAM]);
  remove = async (path) => answer([HOME, SPECS, TEAM].filter((f) => f.path !== path));
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) =>
      url === '/api/trusted-folders' ? list() : remove(JSON.parse(String(init?.body)).path),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = () => render(<TrustedFolders homeDir="/Users/sam" onRemoved={onRemoved} />);
const rows = () => screen.queryAllByRole('listitem').map((li) => li.textContent);
const x = (name: string) => screen.getByRole('button', { name: `Remove ${name}` });
const dialog = () => screen.getByRole('alertdialog');
const confirm = () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Remove' }));

describe('TrustedFolders', () => {
  it('lists the folders, each with what the reader should know about it', async () => {
    list = async () =>
      answer([
        HOME,
        SPECS,
        { path: '/Volumes/Archive', state: 'unreachable' },
        { path: '/old', state: 'moved' },
        { path: '', state: 'invalid' },
        { path: '/tmp/today', state: 'ok', unsaved: true },
      ]);
    show();
    await screen.findByRole('list');
    expect(rows()).toEqual([
      '~Your home folder',
      '~/specs',
      '/Volumes/ArchiveCan\u2019t be reached right now',
      '/oldNow points to another folder',
      '(empty)Not a full folder path, so it opens nothing',
      '/tmp/todayOnly until md-redline restarts',
    ]);
  });

  it('shortens paths in a home folder that is behind a link', async () => {
    list = async () =>
      answer([
        { path: '/data/home/sam', state: 'ok', home: true },
        { path: '/data/home/sam/specs', state: 'ok' },
      ]);
    show();
    await screen.findByRole('list');
    expect(rows()).toEqual(['~Your home folder', '~/specs']);
  });

  it('asks before it removes one, and says it to the app', async () => {
    show();
    await screen.findByRole('list');
    fireEvent.click(x('/Volumes/Team/docs'));
    expect(dialog().textContent).toContain('Remove /Volumes/Team/docs?');
    expect(dialog().textContent).toContain('md-redline will ask before opening anything');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onRemoved).not.toHaveBeenCalled();

    fireEvent.click(x('/Volumes/Team/docs'));
    confirm();
    await waitFor(() => expect(rows()).toEqual(['~Your home folder', '~/specs']));
    expect(onRemoved).toHaveBeenCalledTimes(1);
    // The row that had the focus is gone: the last one has it now.
    await waitFor(() => expect(document.activeElement).toBe(x('~/specs')));
  });

  it('says when removing one changes nothing', async () => {
    show();
    await screen.findByRole('list');
    fireEvent.click(x('~/specs'));
    expect(dialog().textContent).toContain('It is inside ~, which stays trusted');
    cleanup();
    list = async () => answer([{ ...TEAM, stillOpen: { by: 'start', path: '/Volumes/Team' } }]);
    show();
    await screen.findByRole('list');
    fireEvent.click(x('/Volumes/Team/docs'));
    expect(dialog().textContent).toContain('md-redline was started in /Volumes/Team');
  });

  it('names what stays open inside a folder once it is removed', async () => {
    const ask = async (keeps: string[]) => {
      cleanup();
      list = async () => answer([{ ...HOME, keeps }]);
      show();
      await screen.findByRole('list');
      fireEvent.click(x('~'));
      return dialog().textContent;
    };
    expect(await ask(['/Users/sam/specs'])).toContain(
      'in this folder again, except in ~/specs, which stays trusted. Files you have open from the rest of it can',
    );
    expect(await ask(['/Users/sam/specs', '/Users/sam/a'])).toContain(
      'except in ~/specs and 1 other folder inside it, which stay trusted.',
    );
    expect(await ask(['/Users/sam/specs', '/Users/sam/a', '/Users/sam/b'])).toContain(
      'except in ~/specs and 2 other folders inside it, which stay trusted.',
    );
  });

  it('says so when it could not be removed, and keeps the row', async () => {
    remove = async () => failure();
    show();
    await screen.findByRole('list');
    fireEvent.click(x('~/specs'));
    confirm();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not remove ~/specs.');
    expect(rows()).toHaveLength(3);
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it('goes by the list when only the answer was lost', async () => {
    show();
    await screen.findByRole('list');
    remove = async () => {
      list = async () => answer([HOME, SPECS]);
      throw new Error('gone');
    };
    fireEvent.click(x('/Volumes/Team/docs'));
    confirm();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('has open files check their access when nothing was answered at all', async () => {
    show();
    await screen.findByRole('list');
    list = remove = async () => {
      throw new Error('gone');
    };
    fireEvent.click(x('~/specs'));
    confirm();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not check that ~/specs was removed.',
    );
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('says what an empty list means, and when there is no list', async () => {
    list = async () => answer([]);
    show();
    expect(await screen.findByText(/^None yet\./)).not.toBeNull();
    cleanup();
    list = async () => failure();
    show();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the folders.');
  });
});
