// Temporary stand-in for a screen a feature agent has not ported yet. Remove its uses as screens land;
// delete this file once nothing imports it.
export function Placeholder(props: { name: string; owner: string }) {
  return (
    <div class="placeholder">
      <strong>{props.name}</strong>
      <span>not ported yet (owner: {props.owner})</span>
    </div>
  );
}
