import { pathToFileURL } from 'node:url';

export function displayResults(values) {
  return [...new Set(values)].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(displayResults([3, 1, 3, 2])));
  console.log(JSON.stringify(displayResults([10, 2, 10])));
}
