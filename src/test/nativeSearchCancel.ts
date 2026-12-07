import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import postcss from 'postcss';

const CANCEL_BUTTON = '::-webkit-search-cancel-button';

const hidingSelectors: string[] = [];
postcss.parse(readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')).walkRules((rule) => {
    for (const selector of rule.selectors) {
        if (selector.includes(CANCEL_BUTTON)) {
            hidingSelectors.push(selector.replace(CANCEL_BUTTON, ''));
        }
    }
});

export const indexCssHidesNativeSearchCancel = (input: Element): boolean =>
    hidingSelectors.some((selector) => input.matches(selector));
