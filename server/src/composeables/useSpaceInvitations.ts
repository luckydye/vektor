import { createMemo, createSignal } from "solid-js";
import { api, type ReceivedInvitation } from "#api/client.ts";
import { useQuery } from "./query.ts";

/** The spaces the signed-in person is invited to; `linkedId` is the one their mail led them to. */
export function useSpaceInvitations(linkedId: string | null) {
  const { data, refetch } = useQuery<ReceivedInvitation[]>({
    queryKey: ["received_invitations", linkedId],
    queryFn: () => api.invitations.received(linkedId),
  });
  const [answering, setAnswering] = createSignal<string | null>(null);

  async function answer(
    invitation: ReceivedInvitation,
    send: (spaceId: string, id: string) => Promise<void>,
  ) {
    setAnswering(invitation.id);
    try {
      await send(invitation.space.id, invitation.id);
    } finally {
      await refetch();
      setAnswering(null);
    }
  }

  return {
    invitations: createMemo(() => data() ?? []),
    answering,
    /** The link leads to nothing this account can answer. */
    linkIsDead: createMemo(
      () => !!linkedId && !!data() && !data()?.some(({ id }) => id === linkedId),
    ),
    accept: (invitation: ReceivedInvitation) =>
      answer(invitation, api.invitations.accept),
    decline: (invitation: ReceivedInvitation) =>
      answer(invitation, api.invitations.remove),
  };
}
