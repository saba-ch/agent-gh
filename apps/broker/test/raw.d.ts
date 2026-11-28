// Vite's ?raw imports, for reading wrangler.jsonc in a test.
declare module "*?raw" {
	const text: string;
	export default text;
}
