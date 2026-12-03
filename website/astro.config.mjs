// The jittest-ts documentation site: https://gregmking.github.io/jittest-ts/
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightLinksValidator from 'starlight-links-validator';

const GITHUB = 'https://github.com/gregmking/jittest-ts';

export default defineConfig({
  site: 'https://gregmking.github.io',
  base: '/jittest-ts',
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: 'jittest-ts',
      description:
        'Executable evidence for pull-request review: turns TypeScript diffs into failing Vitest tests you can run yourself.',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB }],
      editLink: { baseUrl: `${GITHUB}/edit/main/website/` },
      lastUpdated: true,
      plugins: [starlightLinksValidator({ errorOnLocalLinks: true })],
      sidebar: [
        {
          label: 'Getting started',
          items: ['introduction', 'installation', 'quick-start'],
        },
        {
          label: 'Concepts',
          items: [
            'concepts/how-it-works',
            'concepts/rubfake',
            'concepts/judges-and-scoring',
            'concepts/security-model',
          ],
        },
        {
          label: 'Guides',
          items: [
            'guides/github-actions',
            'guides/local-cli-and-receipts',
            'guides/record-and-replay',
            'guides/benchmarks',
          ],
        },
        {
          label: 'Reference',
          items: ['reference/cli', 'reference/configuration', 'reference/github-action'],
        },
        { label: 'Design', items: ['design'] },
      ],
    }),
  ],
});
