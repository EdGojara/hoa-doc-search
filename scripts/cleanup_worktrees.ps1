# scripts/cleanup_worktrees.ps1  (Ed 2026-12-04: the C: drive filled up with ~240 finished worktrees)
# Removes finished development copies (git worktrees) of this repository. DRY RUN unless -Apply.
#   powershell -ExecutionPolicy Bypass -File scripts/cleanup_worktrees.ps1           # list what would go
#   powershell -ExecutionPolicy Bypass -File scripts/cleanup_worktrees.ps1 -Apply    # remove them
# Routine: a session removes its own worktree once its PR is merged and deployed; run this before starting new work.
# A worktree is removed only when ALL hold:
#   - no uncommitted or untracked changes (node_modules and .claude/ ignored)
#   - its commit is in origin/main, or its branch's PR is MERGED and the commit is in that PR
#   - untouched for at least -IdleHours (default 24), so a running session is never hit
#   - it is not the main checkout or the shared _combined node_modules worktree
# node_modules junctions are unlinked first (never followed), so the shared modules are never deleted.
param([switch]$Apply, [int]$IdleHours = 24, [string]$Repo = '')
$ErrorActionPreference = 'Continue'
# The main checkout: the parent of the shared .git directory, from whichever worktree this script runs.
if (-not $Repo) { $Repo = Split-Path -Parent (git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir) }
$Repo = $Repo -replace '/', '\'
$slug = (git -C $Repo remote get-url origin) -replace '^.*github\.com[:/]', '' -replace '\.git$', ''
git -C $Repo fetch -q origin
$prs = @{}
(gh pr list --repo $slug --state all --limit 1000 --json headRefName,state,headRefOid | ConvertFrom-Json) | ForEach-Object { if (-not $prs.ContainsKey($_.headRefName)) { $prs[$_.headRefName] = $_ } }
$wts = @(); $cur = $null
foreach ($l in (git -C $Repo worktree list --porcelain)) {
  if ($l -like 'worktree *') { $cur = [ordered]@{ path = $l.Substring(9); branch = '(detached)' }; $wts += $cur }
  elseif ($l -like 'branch *') { $cur.branch = $l.Substring(7) -replace '^refs/heads/', '' }
}
$total = 0; $n = 0
foreach ($w in $wts) {
  $p = $w.path -replace '/', '\'
  if ($p -ieq $Repo -or $p -match '\\_combined$' -or -not (Test-Path $p)) { continue }
  $dirty = @(git -C $p status --porcelain 2>$null | Where-Object { $_ -notmatch 'node_modules|^\?\? \.claude/' }).Count
  if ($dirty) { continue }
  $head = git -C $p rev-parse HEAD
  git -C $Repo merge-base --is-ancestor $head origin/main 2>$null; $inMain = ($LASTEXITCODE -eq 0)
  $pr = $prs[$w.branch]; $inPr = $false
  if ($pr -and $pr.state -eq 'MERGED') { git -C $Repo merge-base --is-ancestor $head $pr.headRefOid 2>$null; $inPr = ($LASTEXITCODE -eq 0) }
  if (-not ($inMain -or $inPr)) { continue }
  $gd = git -C $p rev-parse --absolute-git-dir
  $idle = ((Get-Date) - (Get-Item (Join-Path $gd 'index')).LastWriteTime).TotalHours
  if ($idle -lt $IdleHours) { continue }
  $r = robocopy $p C:\__nonexistent_dest /L /S /XJ /BYTES /NJH /NFL /NDL /NC /R:0 /W:0 2>$null
  $mb = 0; $bl = $r | Where-Object { $_ -match '^\s*Bytes\s*:' } | Select-Object -First 1; if ($bl -match 'Bytes\s*:\s*(\d+)') { $mb = [math]::Round([int64]$Matches[1] / 1MB) }
  $total += $mb; $n++
  if ($Apply) {
    Get-ChildItem -Force $p -Attributes ReparsePoint -ErrorAction SilentlyContinue | ForEach-Object { cmd /c rmdir "$($_.FullName)" | Out-Null }
    git -C $Repo worktree remove --force $w.path
    if (Test-Path -LiteralPath $p) { cmd /c rd /s /q "\\?\$p" 2>&1 | Out-Null }
    if ($w.branch -ne '(detached)') { git -C $Repo branch -D $w.branch 2>$null | Out-Null }
    "removed  {0,6} MB  {1}" -f $mb, $p
  } else { "would remove  {0,6} MB  {1}  ({2})" -f $mb, $p, $w.branch }
}
git -C $Repo worktree prune
"{0} worktrees, {1:N1} GB {2}" -f $n, ($total / 1024), $(if ($Apply) { 'freed' } else { 'reclaimable (dry run; rerun with -Apply)' })
