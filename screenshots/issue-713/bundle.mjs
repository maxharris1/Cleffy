import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
const dest = import.meta.dirname;
const define = { 'process.env.NODE_ENV': JSON.stringify('production') };
for (const tier of ['PERSONAL', 'TEACHER', 'ACADEMY'])
    for (const term of ['MONTHLY', 'ANNUAL'])
        define['import.meta.env.VITE_STRIPE_PRICE_' + tier + '_' + term] = JSON.stringify('price_' + tier + term);
const fixtures = {
    'src/features/auth/AuthGates.tsx':
        'export const RequireRegistered=({children})=>children({user:{id:"teacher",email:"ada@example.test",user_metadata:{display_name:"Ada Teacher"}}})',
    'src/lib/supabase.ts':
        'export const isSupabaseConfigured=()=>true;export const supabaseConfig=()=>({});export const requireSupabaseConfig=()=>{};export const getSupabase=()=>{throw new Error("No live data")};',
    'src/features/roster/rosterService.ts': `export const listRoster=async()=>window.rows?[{id:"s1",student_user_id:"s1",display_name:"Ada Lovelace",archived_at:null,claimed_at:null,auth_method:"code"}]:[];
 export const listAssignmentsForStudents=async()=>new Map();
 export const documentIdBatches=()=>{};export const attestationFor=()=>{},attestationProblem=()=>{},provisionStudent=()=>{};`,
    'src/features/billing/useEntitlements.ts': `export const useEntitlements=()=>({loading:false,entitlements:{tier:"free",trial_eligible:window.eligible,source:"none",limits:{students:0,cloud_scores:3}}});`,
};
for (const [label, revision] of Object.entries({ before: process.argv[2], after: process.argv[3] })) {
    const built = await build({
        configFile: false,
        envDir: false,
        logLevel: 'error',
        define,
        resolve: { alias: { '@': resolve('src') } },
        plugins: [
            {
                name: 'revision',
                enforce: 'pre',
                load(id) {
                    const file = relative(process.cwd(), id);
                    if (file in fixtures) {
                        if (file.endsWith('useEntitlements.ts')) {
                            const src = execFileSync('git', ['show', revision + ':' + file], { encoding: 'utf8' });
                            return (
                                src.slice(
                                    src.indexOf('export const trialEligibilityOf'),
                                    src.indexOf('export const useEntitlements'),
                                ) + fixtures[file]
                            );
                        }
                        return fixtures[file];
                    }
                    if (
                        [
                            'src/features/library/LibraryShell.tsx',
                            'src/features/roster/RosterPage.tsx',
                            'src/features/billing/LimitReachedNotice.tsx',
                            'src/features/billing/PricingDialog.tsx',
                            'src/features/billing/limitErrors.ts',
                            'src/ui/Button.tsx',
                        ].includes(file)
                    ) {
                        return execFileSync('git', ['show', revision + ':' + file], { encoding: 'utf8' });
                    }
                },
            },
            react(),
            tailwindcss(),
        ],
        build: {
            lib: { entry: join(dest, 'preview.tsx'), name: 'Preview', formats: ['iife'] },
            write: false,
            target: 'safari17',
            cssTarget: 'safari17',
            minify: false,
        },
    });
    const files = [built].flat().flatMap((r) => r.output);
    for (const f of files) console.log(label, f.fileName, f.code?.length ?? f.source?.length);
    const js = files.find((f) => f.type === 'chunk').code;
    const css = files.find((f) => f.fileName.endsWith('.css')).source;
    writeFileSync(join(process.argv[4], label + '.js'), js);
    writeFileSync(join(process.argv[4], label + '.css'), css);
    writeFileSync(
        join(process.argv[4], label + '.html'),
        `<!doctype html><html lang="en"><meta charset="utf-8"><link rel="stylesheet" href="./${label}.css"><body><div id="root"></div><script>
 window.eligible=location.search.includes('eligible=true'); window.rows=location.search.includes('rows=true');
 window.errors=[];window.onerror=(msg,url,line,col)=>errors.push(msg+' @'+line+':'+col);window.onunhandledrejection=e=>errors.push(String(e.reason));
 const NativeDate=Date;window.Date=class extends NativeDate{constructor(...a){super(...(a.length?a:['2026-12-15T17:00:00Z']))}static now(){return NativeDate.parse('2026-12-15T17:00:00Z')}};
 window.btn=name=>Array.from(document.querySelectorAll('button')).find(el=>el.textContent.trim()===name);
 </script><script src="./${label}.js"></script></body></html>`,
    );
}
