/** What the host calls the place a deleted file goes: its menus and notices say the same here. */
export function trashNameFor(platform: string | null | undefined): 'Trash' | 'Recycle Bin' {
  return platform === 'win32' ? 'Recycle Bin' : 'Trash';
}
