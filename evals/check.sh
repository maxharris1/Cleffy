cd ~/cleffy-evals-tmp/full; . ~/.nvm/nvm.sh >/dev/null
for i in $(seq 40); do [ -e node_modules/prettier/bin/prettier.cjs ] && break; sleep 3; done
ls -a | grep -i prettier; ls node_modules | wc -l
mv evals/fake-claude.mjs ../fake-claude.mjs; chmod +x ../fake-claude.mjs
FAKE=good timeout 60 node evals/agents/run.mjs --trials 1 --concurrency 9 --claude ~/cleffy-evals-tmp/fake-claude.mjs --out ../fake-good > ../good.txt 2>&1 &
FAKE=bad timeout 150 node evals/agents/run.mjs --trials 1 --concurrency 9 --claude ~/cleffy-evals-tmp/fake-claude.mjs --out ../fake-bad > ../bad.txt 2>&1 &
wait; echo GOOD; cat ../good.txt; echo BAD; cat ../bad.txt
npx prettier --check evals; npx eslint evals | tail -20
