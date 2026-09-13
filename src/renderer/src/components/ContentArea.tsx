import { useNavStore } from '../stores/navStore'
import { TracksView } from '../views/TracksView'
import { AlbumsView } from '../views/AlbumsView'
import { ArtistsView } from '../views/ArtistsView'

export function ContentArea() {
  const section = useNavStore((s) => s.section)

  switch (section) {
    case 'albums':
      return <AlbumsView />
    case 'artists':
      return <ArtistsView />
    case 'tracks':
    default:
      return <TracksView />
  }
}
