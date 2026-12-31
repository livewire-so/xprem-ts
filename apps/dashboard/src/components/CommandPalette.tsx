import { useQuery } from '@tanstack/react-query';
import {
  Bot,
  Box,
  CircleUser,
  FileText,
  GitBranch,
  HardDriveDownload,
  Info,
  KeyRound,
  Settings,
  Users,
} from 'lucide-react';
import { useNavigate } from 'react-router';
import { api } from '@/lib/api';
import { useSelectedApp } from '@/lib/SelectedAppContext';
import { useSettings } from '@/lib/SettingsContext';
import { useCurrentUser } from '@/lib/CurrentUserContext';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command';

type NavigationItem = {
  label: string;
  path: string;
  icon: typeof Box;
};

export const CommandPalette = ({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const navigate = useNavigate();
  const { CONTROL_PLANE_ENABLED } = useSettings();
  const { isAdmin } = useCurrentUser();
  const { apps, selectedAppId, setSelectedAppId } = useSelectedApp();

  const channelsQuery = useQuery({
    queryKey: ['channels', selectedAppId],
    queryFn: () => api.getChannels(),
    enabled: open && !!selectedAppId,
  });
  const branchesQuery = useQuery({
    queryKey: ['branches', selectedAppId],
    queryFn: () => api.getBranches(),
    enabled: open && !!selectedAppId,
  });

  const appNavigation: NavigationItem[] = selectedAppId
    ? [
        ...(CONTROL_PLANE_ENABLED
          ? [{ label: 'Updates', path: '/updates', icon: HardDriveDownload }]
          : []),