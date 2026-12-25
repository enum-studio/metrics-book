/** A file's name from a title, which may hold what no file name does. */
export const fileName = (name: string) => name.replace(/[\\/:*?"<>|]+/g, " ");

/** Saves a file under a name made safe for every system. */
export function saveFile(file: Blob, name: string) {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName(name);
  anchor.click();
  URL.revokeObjectURL(url);
}
