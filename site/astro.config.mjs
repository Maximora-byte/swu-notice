import { defineConfig } from 'astro/config';

const rawSite = process.env.PUBLIC_SITE_URL?.trim();
const parsedSite = rawSite && /^https?:\/\//i.test(rawSite) && URL.canParse(rawSite)
  ? new URL(rawSite)
  : undefined;
const site = parsedSite && !parsedSite.username && !parsedSite.password
  ? parsedSite.origin
  : undefined;

export default defineConfig({
  ...(site ? { site } : {}),
  output: 'static',
  trailingSlash: 'always',
});
