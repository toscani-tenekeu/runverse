// OWNER: projects. Placeholder from Phase 1 (rendered by /s/:id for kind 'workspace').
import { Placeholder } from '../Placeholder';

export function ProjectWorkspace(props: { id: string }) {
  return <div style={{ height: '100svh' }}><Placeholder name={`Project ${props.id}`} owner="projects" /></div>;
}
