select json_agg(json_build_object('name', event_name, 'link', share_link, 'date', event_date) order by event_date desc)
from events where is_archived = false and is_active = true;
