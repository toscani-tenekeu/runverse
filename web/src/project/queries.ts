// Router queries over the project client (./api.ts), shared by the project screens.
import { query } from '@solidjs/router';
import { getTemplates, getWorkspaceInfo } from './api';

/** The framework templates, and whether projects are on at all. */
export const templatesQuery = query(getTemplates, 'workspace-templates');

/** One project's state (template, owner, running, expiry). */
export const workspaceQuery = query((id: string) => getWorkspaceInfo(id), 'workspace');
