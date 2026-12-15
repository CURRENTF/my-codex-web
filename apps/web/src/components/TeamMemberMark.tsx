// Member order is persisted with the team, including across renames.
export function memberTone(index: number) {
  return index % 6;
}

export function TeamMemberMark({ index }: { index: number }) {
  return <span className="team-member-mark" aria-hidden="true">{index + 1}</span>;
}
