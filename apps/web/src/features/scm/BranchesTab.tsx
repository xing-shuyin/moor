import { useState } from "react";
import type { ScmBranchInfo, ScmStatus, ScmSyncResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";
import type { ScmContext } from "./context";

export interface BranchesTabProps {
	ctx: ScmContext;
	status: ScmStatus;
	branchInfos: ScmBranchInfo[];
	remoteBranches: string[];
	/** Called after an operation that may leave conflicts (merge / rebase) so the shell can refresh. */
	onOperationResult: (output: string) => void;
}

export function BranchesTab({ ctx, status, branchInfos, remoteBranches, onOperationResult }: BranchesTabProps) {
	const { t } = useI18n();
	const { workspaceId, notify, busy, post, runAction, refresh } = ctx;
	const [newBranch, setNewBranch] = useState("");

	const createBranch = () => {
		const name = newBranch.trim();
		if (!name) return;
		void runAction("branch", t("scm.branches.createLabel"), async () => {
			const res = await post("branch", { branch: name });
			setNewBranch("");
			return res;
		});
	};

	const mergeOrRebase = async (mode: "merge" | "rebase", target: string) => {
		ctx.setBusy?.(mode);
		try {
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/${mode}`, { branch: target });
			onOperationResult(res.output || (res.status.operation ? t("scm.branches.conflictContinue") : mode === "merge" ? t("scm.branches.mergeDone") : t("scm.branches.rebaseDone")));
			refresh();
		} catch (err) {
			notify(t("scm.branches.mergeFailed", { mode: mode === "merge" ? t("scm.branches.mergeMode") : "Rebase", detail: errorText(err) }), "error");
		} finally {
			ctx.setBusy?.(null);
		}
	};

	const renameBranch = (from: string) => {
		const to = window.prompt(t("scm.branches.renamePrompt", { from }), from);
		if (!to?.trim() || to.trim() === from) return;
		void runAction("branch-rename", t("scm.branches.renameLabel"), () => post("branch/rename", { from, to: to.trim() }));
	};

	const deleteBranch = async (branch: string, force = false) => {
		if (!force && !window.confirm(t("scm.branches.confirmDelete", { branch }))) return;
		ctx.setBusy?.("branch-delete");
		try {
			await post("branch/delete", { branch, force });
			notify(t("scm.branches.deleted", { branch }), "ok");
			refresh();
		} catch (err) {
			const text = errorText(err);
			if (!force && /not fully merged|未合并/i.test(text)) {
				if (window.confirm(t("scm.branches.confirmForceDelete", { text }))) {
					await deleteBranch(branch, true);
					return;
				}
			} else {
				notify(text, "error");
			}
		} finally {
			ctx.setBusy?.(null);
		}
	};

	const currentBranch = status.branch;
	const locals = new Set(branchInfos.map((b) => b.name));
	const remoteOnly = remoteBranches.filter((rb) => {
		const slash = rb.indexOf("/");
		return slash < 0 || !locals.has(rb.slice(slash + 1));
	});

	return (
		<div className="git-branches">
			<div className="git-branch-create">
				<input
					className="input"
					style={{ height: 28, fontSize: 12 }}
					value={newBranch}
					onChange={(e) => setNewBranch(e.target.value)}
					placeholder={t("scm.branches.newBranchPlaceholder")}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							createBranch();
						}
					}}
				/>
				<button type="button" className="btn sm primary" disabled={Boolean(busy) || !newBranch.trim()} onClick={createBranch}>
					<Icon name="plus" size={12} /> {t("scm.branches.createAndSwitch")}
				</button>
			</div>

			<div className="scm-section-head" style={{ padding: "10px 12px 4px" }}>
				<span>{t("scm.branches.localBranches")}</span>
				<span className="badge">{branchInfos.length}</span>
			</div>
			<div className="git-branch-list">
				{branchInfos.map((branch) => (
					<div key={branch.name} className={`git-branch-row ${branch.current ? "current" : ""}`}>
						<span className={`git-branch-dot ${branch.current ? "on" : ""}`} aria-hidden="true" />
						<div className="git-branch-main">
							<div className="row" style={{ gap: 6, minWidth: 0 }}>
								<span className="mono git-branch-name" title={branch.name}>
									{branch.name}
								</span>
								{branch.current && <span className="badge accent">{t("scm.branches.current")}</span>}
								{typeof branch.ahead === "number" && branch.ahead > 0 && (
									<span className="badge green" data-tip={t("scm.branches.aheadUpstream")}>
										↑{branch.ahead}
									</span>
								)}
								{typeof branch.behind === "number" && branch.behind > 0 && (
									<span className="badge amber" data-tip={t("scm.branches.behindUpstream")}>
										↓{branch.behind}
									</span>
								)}
							</div>
							<div className="git-branch-sub">
								{branch.upstream ? <span className="mono">{branch.upstream}</span> : <span className="faint">{t("scm.branches.noUpstream")}</span>}
								{branch.subject && (
									<>
										<span className="faint"> · </span>
										<span className="git-branch-subject" title={branch.subject}>
											{branch.subject}
										</span>
									</>
								)}
								{branch.date && <span className="faint"> · {branch.date}</span>}
							</div>
						</div>
						{!branch.current && (
							<button
								type="button"
								className="btn sm ghost"
								disabled={Boolean(busy) || Boolean(status.operation)}
								onClick={() => void runAction("checkout", t("scm.branches.switchBranchLabel"), () => post("checkout", { branch: branch.name }))}
							>
								{t("scm.branches.switch")}
							</button>
						)}
						{!branch.current && (
							<button
								type="button"
								className="btn sm ghost"
								data-tip={t("scm.branches.mergeIntoCurrentTip", { branch: branch.name, current: currentBranch })}
								disabled={Boolean(busy) || Boolean(status.operation)}
								onClick={() => void mergeOrRebase("merge", branch.name)}
							>
								{t("scm.branches.mergeIntoCurrent")}
							</button>
						)}
						<Dropdown
							variant="icon"
							align="right"
							direction="down"
							title={t("scm.branches.actions")}
							className="icon-btn sm"
							trigger={<Icon name="more" size={13} />}
						>
							{(close) => (
								<>
									{!branch.current && (
										<button
											type="button"
											className="dropdown-item"
											disabled={Boolean(busy) || Boolean(status.operation)}
											onClick={() => {
												close();
												void mergeOrRebase("rebase", branch.name);
											}}
										>
											<span className="di-main">{t("scm.branches.rebaseCurrentOnto")}</span>
											<span className="di-sub">git rebase {branch.name}</span>
										</button>
									)}
									<button
										type="button"
										className="dropdown-item"
										disabled={Boolean(busy)}
										onClick={() => {
											close();
											renameBranch(branch.name);
										}}
									>
										<span className="di-main">{t("scm.branches.renameMenu")}</span>
									</button>
									{!branch.current && (
										<button
											type="button"
											className="dropdown-item"
											disabled={Boolean(busy)}
											onClick={() => {
												close();
												void deleteBranch(branch.name);
											}}
										>
											<span className="di-main danger-text">{t("scm.branches.deleteMenu")}</span>
										</button>
									)}
								</>
							)}
						</Dropdown>
					</div>
				))}
				{branchInfos.length === 0 && <div className="scm-empty">{t("scm.branches.noLocal")}</div>}
			</div>

			<div className="scm-section-head" style={{ padding: "14px 12px 4px" }}>
				<span>{t("scm.branches.remoteBranches")}</span>
				<span className="badge">{remoteOnly.length}</span>
			</div>
			<div className="git-branch-list">
				{remoteOnly.map((rb) => (
					<div key={rb} className="git-branch-row">
						<span className="git-branch-dot remote" aria-hidden="true" />
						<div className="git-branch-main">
							<span className="mono git-branch-name">{rb}</span>
						</div>
						<button
							type="button"
							className="btn sm ghost"
							disabled={Boolean(busy) || Boolean(status.operation)}
							data-tip={t("scm.branches.checkoutRemoteTip")}
							onClick={() => void runAction("checkout-remote", t("scm.branches.checkoutRemoteLabel"), () => post("checkout-remote", { branch: rb }))}
						>
							{t("scm.branches.checkout")}
						</button>
					</div>
				))}
				{remoteOnly.length === 0 && <div className="scm-empty">{t("scm.branches.noRemote")}</div>}
			</div>
		</div>
	);
}
